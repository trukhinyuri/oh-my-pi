/**
 * `omp --restore` goes on with the turn a session's last process left
 * unfinished, so it assumes that process is gone. While another live omp
 * process still writes the session, the launch must stop before anything is
 * written: going on would move this process to a copy of the session and run
 * the cut-off turn a second time beside the live one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { stopThemeWatcher } from "@oh-my-pi/pi-tui/theme";
import {
	__resetDirsFromEnvForTests,
	getProjectDir,
	setAgentDir,
	setInteractiveHost,
	TempDir,
} from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../src/session/session-manager.ts");

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalPiProfile = process.env.PI_PROFILE;
const originalOmpProfile = process.env.OMP_PROFILE;
let agentDir: TempDir | undefined;

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}

beforeEach(() => {
	// Resuming records breadcrumbs under the agent dir.
	agentDir = TempDir.createSync("@omp-restore-live-writer-agent-");
	setAgentDir(agentDir.join("agent"));
});

afterEach(() => {
	vi.restoreAllMocks();
	restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
	restoreEnv("PI_PROFILE", originalPiProfile);
	restoreEnv("OMP_PROFILE", originalOmpProfile);
	__resetDirsFromEnvForTests();
	agentDir?.removeSync();
});

class ProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "ProcessExitSignal";
	}
}

/**
 * Another omp process that resumed `sessionFile` and wrote to it, as the process
 * running a turn has: it holds the session's ownership lease until it dies.
 */
async function startLiveWriter(tempDir: TempDir, sessionFile: string): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
	const script = tempDir.join("live-writer.ts");
	await Bun.write(
		script,
		[
			`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
			"const manager = await SessionManager.open(process.argv[2], undefined, undefined, { suppressBreadcrumb: true });",
			'manager.appendMessage({ role: "user", content: "a turn in progress", timestamp: Date.now() });',
			"await manager.flush();",
			'process.stdout.write("writing\\n");',
			"for await (const _line of console) {}",
		].join("\n"),
	);
	// The live `process.env`, so the writer meets this test run's private session-owner leases.
	const writer = Bun.spawn([process.execPath, script, sessionFile], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const reader = writer.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	if (!value || !new TextDecoder().decode(value).startsWith("writing")) {
		writer.kill("SIGKILL");
		throw new Error(`The live writer did not start: ${await new Response(writer.stderr).text()}`);
	}
	return writer;
}

interface RestoreLaunch {
	exitCodes: number[];
	stderr: string;
	/** The session file the launch went on to build a session for, if it got that far. */
	constructedFor: string | undefined;
}

/** `omp --restore <sessionFile>` from a terminal, stopped where the agent session would be built. */
async function launchRestore(sessionFile: string): Promise<RestoreLaunch> {
	using authDir = TempDir.createSync("@omp-restore-live-writer-auth-");
	const authStorage = await AuthStorage.create(path.join(authDir.path(), "auth.db"));
	const rawArgs = ["--restore", sessionFile];
	const parsed = parseArgs(rawArgs);
	parsed.noExtensions = true;
	parsed.noSkills = true;
	parsed.noRules = true;
	parsed.noLsp = true;
	const launch: RestoreLaunch = { exitCodes: [], stderr: "", constructedFor: undefined };
	let built: SessionManager | undefined;
	const previousHost = setInteractiveHost(false);
	const originalIsTTY = process.stdin.isTTY;
	// `--restore` requires an interactive terminal.
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		launch.exitCodes.push(code ?? 0);
		throw new ProcessExitSignal(code ?? 0);
	}) as typeof process.exit);
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array): boolean => {
		launch.stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stderr.write);
	try {
		await runRootCommand(parsed, rawArgs, {
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			discoverAuthStorage: async () => authStorage,
			createAgentSession: async options => {
				built = options?.sessionManager;
				launch.constructedFor = built?.getSessionFile();
				throw new Error("stop before the agent session");
			},
		});
	} catch (error) {
		const stopped = error instanceof Error && error.message === "stop before the agent session";
		if (!(error instanceof ProcessExitSignal) && !stopped) throw error;
	} finally {
		vi.restoreAllMocks();
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		setInteractiveHost(previousHost);
		// An interactive launch starts the theme watcher and its SIGWINCH listener.
		stopThemeWatcher();
		await built?.close();
		authStorage.close();
	}
	return launch;
}

function sessionFilesIn(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(name => name.endsWith(".jsonl"))
		.sort();
}

describe("omp --restore of a session another omp process still writes", () => {
	it("exits with an error and writes nothing, then restores once that process is gone", async () => {
		using tempDir = TempDir.createSync("@omp-restore-live-writer-");
		// Recorded in the launch directory, so resuming it switches no project.
		const creator = SessionManager.create(getProjectDir(), tempDir.path(), new FileSessionStorage());
		await creator.ensureOnDisk();
		creator.appendMessage({ role: "user", content: "run the long command", timestamp: Date.now() });
		const sessionFile = creator.getSessionFile();
		if (!sessionFile) throw new Error("Expected a session file");
		await creator.close();

		const writer = await startLiveWriter(tempDir, sessionFile);
		let refused: RestoreLaunch;
		let journal: string;
		try {
			journal = fs.readFileSync(sessionFile, "utf8");
			refused = await launchRestore(sessionFile);
		} finally {
			writer.kill("SIGKILL");
			await writer.exited;
		}
		expect(refused.exitCodes).toEqual([1]);
		expect(refused.constructedFor).toBeUndefined();
		expect(refused.stderr).toContain(`Cannot restore session "${sessionFile}"`);
		expect(refused.stderr).toContain("another live omp process still writes it");
		expect(fs.readFileSync(sessionFile, "utf8")).toBe(journal);
		expect(sessionFilesIn(tempDir.path())).toEqual([path.basename(sessionFile)]);

		// The kernel dropped the dead writer's lease: the same launch goes on with the session.
		const restored = await launchRestore(sessionFile);
		expect(restored.exitCodes).toEqual([]);
		expect(restored.constructedFor).toBe(sessionFile);
	}, 30_000);
});
