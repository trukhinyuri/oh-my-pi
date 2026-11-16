/**
 * Thin CLI commands over the daemon socket: `omp council controls|join|stop|open`.
 * The CLI holds only the bearer token (read/act tiers): it can tighten controls
 * and stop everything, but relaxing controls, joining sessions or consenting
 * needs the council window (presence + polkit, I11/A12).
 */
import { logger } from "@oh-my-pi/pi-utils";
import { CONTROL_KEYS } from "./controls";
import { CouncilClient, CouncilRpcError } from "./client";
import { defaultCouncilPaths, resolveDaemonPaths } from "./paths";
import { COUNCIL_IPC_ERRORS } from "../ipc-protocol";
import type { Controls, Install } from "../types";

export interface CouncilCliOptions {
	install: Install;
	argv: string[];
}

async function connect(install: Install): Promise<CouncilClient> {
	const paths = resolveDaemonPaths(defaultCouncilPaths(), install);
	try {
		return await CouncilClient.connect(paths.socket, paths.token);
	} catch (error) {
		throw new Error(
			`council daemon (${install}) is not reachable at ${paths.socket}: ${error instanceof Error ? error.message : String(error)}. Start it: systemctl --user start omp-council@${install}`,
		);
	}
}

function explain(error: unknown): string {
	if (error instanceof CouncilRpcError) {
		if (error.code === COUNCIL_IPC_ERRORS.presenceRequired || error.code === COUNCIL_IPC_ERRORS.tierDenied) {
			return `${error.message} — this change needs a confirmation in the council window`;
		}
		return error.message;
	}
	return error instanceof Error ? error.message : String(error);
}

/** `omp council controls [--persona <id>] [mute|deaf|blind|dnd|paused]=on|off …` (no assignments: print). */
export async function runCouncilControls({ install, argv }: CouncilCliOptions): Promise<number> {
	let personaId: string | undefined;
	const patch: Partial<Controls> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--persona") {
			personaId = argv[++i];
			continue;
		}
		if (arg === "--install") {
			i++; // consumed by the CLI dispatcher
			continue;
		}
		if (arg.startsWith("--install=")) continue;
		const m = /^(\w+)=(on|off|true|false|1|0)$/.exec(arg);
		if (!m || !(CONTROL_KEYS as readonly string[]).includes(m[1])) {
			process.stderr.write(`unknown argument ${arg}; use ${CONTROL_KEYS.join("|")}=on|off\n`);
			return 2;
		}
		patch[m[1] as keyof Controls] = ["on", "true", "1"].includes(m[2]);
	}
	const client = await connect(install);
	try {
		const controls = Object.keys(patch).length
			? await client.call("council.controls.set", { ...(personaId ? { personaId } : {}), controls: patch })
			: await client.call("council.controls.get", personaId ? { personaId } : {});
		process.stdout.write(`${CONTROL_KEYS.map(k => `${k}=${controls[k] ? "on" : "off"}`).join(" ")}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`${explain(error)}\n`);
		return 1;
	} finally {
		client.close();
	}
}

/** `omp council stop`: stop-all (every control on, every activity aborted). */
export async function runCouncilStop({ install }: CouncilCliOptions): Promise<number> {
	const client = await connect(install);
	try {
		await client.call("council.controls.stopAll", {});
		process.stdout.write("council: stopped (mic, screen, speech, proactivity and runs are off)\n");
		return 0;
	} catch (error) {
		process.stderr.write(`${explain(error)}\n`);
		return 1;
	} finally {
		client.close();
	}
}

/** `omp council join`: list joinable sessions; the join itself is confirmed in the council window (I10). */
export async function runCouncilJoin({ install, argv }: CouncilCliOptions): Promise<number> {
	const client = await connect(install);
	try {
		const sessions = await client.call("council.session.list", {});
		for (const s of sessions) process.stdout.write(`${s.ref}\t${s.harness}\t${s.routes.join(",")}\t${s.title}\n`);
		const positional = argv.filter(
			(a, i) => a !== "--install" && argv[i - 1] !== "--install" && !a.startsWith("--install="),
		);
		if (positional.length) {
			process.stderr.write(
				"joining a session needs your confirmation in the council window (Сессии → Подключить)\n",
			);
			return 1;
		}
		return 0;
	} catch (error) {
		process.stderr.write(`${explain(error)}\n`);
		return 1;
	} finally {
		client.close();
	}
}

/**
 * `omp council open [chat|persona]` — notification click action. The desktop app's
 * single-instance lock forwards `--council` to a running window (which navigates to
 * Council) or starts one; the Hyprland focus then raises it on Wayland.
 */
export async function runCouncilOpen(_opts: CouncilCliOptions): Promise<number> {
	try {
		Bun.spawn(["omp-desktop", "--council"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		}).unref();
	} catch (error) {
		logger.error("council open: could not start omp-desktop", { error: String(error) });
		process.stderr.write("could not open the council window (omp-desktop not found)\n");
		return 1;
	}
	const focus = Bun.spawn(["hyprctl", "dispatch", 'hl.dsp.focus({ window = "class:omp-desktop" })'], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	await focus.exited;
	return 0;
}
