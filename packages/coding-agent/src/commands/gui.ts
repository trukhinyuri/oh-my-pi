/**
 * Launch the omp Desktop GUI (Electron application connected over `omp acp`).
 */
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, getProjectDir } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { guiHelp as commandHelp } from "../cli/command-help";

export interface GuiLaunchResolution {
	cmd: string[];
	cwd: string;
	env: Record<string, string>;
}

export function resolveGuiLaunchCommand(options: {
	cwd?: string;
	devtools?: boolean;
	extraArgs?: string[];
}): GuiLaunchResolution {
	const resolvedCwd = path.resolve(options.cwd ?? getProjectDir());
	const forwardArgs: string[] = [resolvedCwd];
	if (options.devtools) {
		forwardArgs.push("--devtools");
	}
	if (options.extraArgs && options.extraArgs.length > 0) {
		forwardArgs.push(...options.extraArgs);
	}

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") {
			env[key] = value;
		}
	}
	env.OMP_DESKTOP_CWD = resolvedCwd;

	const localDesktopBin = path.join(os.homedir(), ".local", "bin", "omp-desktop");
	const siblingLaunchScript = path.resolve(import.meta.dir, "../../../desktop/scripts/launch.ts");
	const whichDesktop = $which("omp-desktop");

	if (fsSync.existsSync(localDesktopBin)) {
		return {
			cmd: [localDesktopBin, ...forwardArgs],
			cwd: resolvedCwd,
			env,
		};
	}

	if (fsSync.existsSync(siblingLaunchScript)) {
		const bunBin = $which("bun") ?? process.execPath;
		return {
			cmd: [bunBin, "run", siblingLaunchScript, ...forwardArgs],
			cwd: resolvedCwd,
			env,
		};
	}

	if (whichDesktop) {
		return {
			cmd: [whichDesktop, ...forwardArgs],
			cwd: resolvedCwd,
			env,
		};
	}

	return {
		cmd: [localDesktopBin, ...forwardArgs],
		cwd: resolvedCwd,
		env,
	};
}

export default class Gui extends Command {
	static description = commandHelp.description;

	static args = {
		directory: Args.string({
			description: "Workspace directory to open in the desktop GUI",
			required: false,
		}),
	};

	static flags = {
		dir: Flags.string({ char: "C", description: "Open a specific project directory" }),
		wait: Flags.boolean({ char: "w", description: "Wait for the desktop window to exit", default: false }),
		devtools: Flags.boolean({ description: "Open Chrome DevTools on startup", default: false }),
	};

	static examples = ["omp gui", "omp desktop", "omp gui ~/projects/app", "omp desktop -C ~/projects/app --wait"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Gui);
		const targetCwd = flags.dir ?? args.directory ?? getProjectDir();
		const resolution = resolveGuiLaunchCommand({
			cwd: targetCwd,
			devtools: flags.devtools,
		});

		const binaryPath = resolution.cmd[0];
		const scriptArg = resolution.cmd[1] === "run" ? resolution.cmd[2] : binaryPath;
		if (!fsSync.existsSync(scriptArg)) {
			console.error(`omp desktop launcher not found at ${scriptArg}. Build or install packages/desktop first.`);
			process.exitCode = 1;
			return;
		}

		const child = Bun.spawn(resolution.cmd, {
			cwd: resolution.cwd,
			env: resolution.env,
			stdin: "ignore",
			stdout: flags.wait ? "inherit" : "ignore",
			stderr: flags.wait ? "inherit" : "ignore",
		});

		if (flags.wait) {
			const exitCode = await child.exited;
			process.exitCode = exitCode;
		} else {
			child.unref();
		}
	}
}
