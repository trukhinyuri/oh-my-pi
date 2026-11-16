/**
 * Filesystem layout the daemon owns under `~/.omp/council/` (spec §4) and the
 * per-install runtime socket (spec §6, IPC).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CouncilPaths } from "../contracts";
import type { Install } from "../types";

export interface DaemonPaths extends CouncilPaths {
	install: Install;
	socket: string;
	token: string;
	liveLock: string;
	/** Which install the user selected as live ("Облако / Локально"). */
	livePreference: string;
	controls: string;
	chats: string;
	messages: string;
	outbox: string;
	feed: string;
	latest: string;
	privacyLog: string;
	watchRules: string;
	routines: string;
	missions: string;
	inbox: string;
	deadLetter: string;
	claims: string;
	runs: string;
	locks: string;
	usage: string;
	schedulerState: string;
	models: string;
	sessions: string;
	uptimeLog: string;
	settings: string;
	calls: string;
	perception: string;
	positions: string;
	webhookToken: string;
	runOverlay: string;
	proactivity: string;
}

export function defaultCouncilPaths(): CouncilPaths {
	const home = os.homedir();
	const root = path.join(home, ".omp", "council");
	return {
		root,
		memoryRoot: path.join(home, "Documents", "Knowledge", "90 Council"),
		keysDir: path.join(root, "keys"),
		runtimeDir: process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `omp-council-${process.getuid?.() ?? 0}`),
	};
}

export function councilSocketPath(runtimeDir: string, install: Install): string {
	return path.join(runtimeDir, `omp-council-${install}.sock`);
}

export function resolveDaemonPaths(base: CouncilPaths, install: Install): DaemonPaths {
	const r = base.root;
	return {
		...base,
		install,
		socket: councilSocketPath(base.runtimeDir, install),
		token: path.join(r, "ipc.token"),
		liveLock: path.join(r, "live.lock"),
		livePreference: path.join(r, "live.json"),
		controls: path.join(r, "controls.json"),
		chats: path.join(r, "chats.json"),
		messages: path.join(r, "messages"),
		outbox: path.join(r, "outbox"),
		feed: path.join(r, "feed.jsonl"),
		latest: path.join(r, "LATEST"),
		privacyLog: path.join(r, "privacy.jsonl"),
		watchRules: path.join(r, "watch-rules.jsonl"),
		routines: path.join(r, "routines"),
		missions: path.join(r, "missions"),
		inbox: path.join(r, "inbox"),
		deadLetter: path.join(r, "inbox", "dead-letter"),
		claims: path.join(r, "claims"),
		runs: path.join(r, "runs"),
		locks: path.join(r, "locks"),
		usage: path.join(r, "usage.jsonl"),
		schedulerState: path.join(r, "scheduler.json"),
		models: path.join(r, "models"),
		sessions: path.join(r, "sessions"),
		uptimeLog: path.join(r, `uptime-${install}.jsonl`),
		settings: path.join(r, "settings.json"),
		calls: path.join(r, "calls"),
		perception: path.join(r, "perception"),
		positions: path.join(r, "positions.jsonl"),
		webhookToken: path.join(r, "webhook.token"),
		runOverlay: path.join(r, "run-overlay.yml"),
		proactivity: path.join(r, "proactivity.json"),
	};
}

/** Create every directory the daemon writes to, owner-only. */
export function ensureDaemonDirs(paths: DaemonPaths): void {
	for (const dir of [
		paths.root,
		paths.runtimeDir,
		paths.messages,
		paths.outbox,
		paths.routines,
		paths.missions,
		paths.inbox,
		paths.deadLetter,
		paths.claims,
		paths.runs,
		paths.locks,
		paths.models,
		paths.sessions,
		paths.calls,
		paths.perception,
	]) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
}
