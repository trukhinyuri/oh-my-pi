/**
 * Omarchy bar indicator (packages/desktop/quickshell/omp.council):
 * - Model.js speaks the daemon wire contract (hello with token first, read-tier methods only) and never shows a
 *   capture state it has not observed: missing `status.perception`, a lost connection or a rejected token is
 *   "unknown", not "off";
 * - the real CouncilConnection.qml, run by Quickshell against the protocol-conformant test daemon, follows
 *   perception/activity events live and hides when the daemon goes away.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { COUNCIL_IPC_TIERS } from "@oh-my-pi/pi-coding-agent/council/ipc-protocol";
import { TestDaemon } from "./fixture/test-daemon";

const PLUGIN_DIR = path.resolve(import.meta.dir, "../../quickshell/omp.council");
const SHELL_DIR = path.resolve(import.meta.dir, "quickshell");

interface View {
	visible: boolean;
	unknown: boolean;
	screen: boolean;
	mic: boolean;
	speaking: string[];
	label: string;
	tooltip: string;
}
interface State {
	phase: string;
	perception: { screen: boolean; mic: boolean } | null;
	names: Record<string, string>;
	activity: Record<string, string>;
}
interface ModelApi {
	TOPICS: string[];
	initialState(install: string): State;
	helloLine(token: string): string;
	handle(state: State, text: string): { state: State; send: string[] };
	disconnected(state: State): State;
	view(state: State, ru: boolean): View;
	reconnectDelay(attempt: number): number;
}

/** Model.js is a QML `.pragma library` script; evaluate it as a plain script and expose its functions. */
function loadModel(): ModelApi {
	const source = fs.readFileSync(path.join(PLUGIN_DIR, "Model.js"), "utf8").replace(/^\.pragma library\s*$/m, "");
	const names = ["TOPICS", "initialState", "helloLine", "handle", "disconnected", "view", "reconnectDelay"];
	return new Function(`${source}\nreturn { ${names.join(", ")} };`)() as ModelApi;
}

const Model = loadModel();
const reply = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const event = (e: unknown) =>
	JSON.stringify({ jsonrpc: "2.0", method: "council.event", params: { subscriptionId: "s", event: e } });

function online(): State {
	let s = Model.handle(Model.initialState("main"), reply(1, { live: true })).state;
	s = Model.handle(s, reply(3, [{ id: "vera", name: "Вера" }])).state;
	return s;
}

describe("bar indicator model", () => {
	test("hello carries the token first; after it only read-tier methods are requested", () => {
		const hello = JSON.parse(Model.helloLine("tok"));
		expect(hello).toMatchObject({ id: 1, method: "council.hello", params: { token: "tok", protocol: 1 } });
		const { send } = Model.handle(Model.initialState("main"), reply(1, { live: true }));
		const methods = send.map(l => JSON.parse(l).method as keyof typeof COUNCIL_IPC_TIERS);
		expect(methods).toEqual(["council.status", "council.persona.list", "council.events.subscribe"]);
		for (const m of methods) expect(COUNCIL_IPC_TIERS[m]).toBe("read");
		expect(JSON.parse(send[2]).params.topics).toEqual(["perception_indicator", "activity", "status"]);
		for (const l of [Model.helloLine("t"), ...send]) expect(l.endsWith("\n")).toBe(true);
	});

	test("capture state comes only from the daemon; missing field, disconnect and bad token are unknown", () => {
		let s = online();
		expect(Model.view(s, true)).toMatchObject({ visible: true, unknown: true, screen: false, mic: false });
		s = Model.handle(s, reply(2, { live: true, personas: [], perception: { screen: false, mic: true } })).state;
		expect(Model.view(s, true)).toMatchObject({ unknown: false, screen: false, mic: true });
		s = Model.handle(s, event({ topic: "perception_indicator", screen: true, mic: true })).state;
		expect(Model.view(s, false)).toMatchObject({ screen: true, mic: true });
		// A status from a daemon without the field keeps the last observed state instead of inventing "off".
		s = Model.handle(s, event({ topic: "status", status: { live: true, personas: [] } })).state;
		expect(s.perception).toEqual({ screen: true, mic: true });
		const gone = Model.disconnected(s);
		expect(gone.perception).toBeNull();
		expect(Model.view(gone, true).visible).toBe(false);
		const rejected = Model.handle(
			Model.initialState("main"),
			JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "bad token" } }),
		).state;
		expect(Model.view(Model.disconnected(rejected), true)).toMatchObject({ visible: true, unknown: true });
		expect(Model.view(rejected, true).tooltip).toContain("токен");
	});

	test("speaking personas by name; unknown persona triggers a name refresh; RU/EN tooltips", () => {
		let s = online();
		let r = Model.handle(s, event({ topic: "activity", personaId: "vera", activity: "speaking" }));
		expect(r.send).toEqual([]);
		s = r.state;
		expect(Model.view(s, true)).toMatchObject({ speaking: ["Вера"], label: "Вера" });
		expect(Model.view(s, true).tooltip).toContain("Говорит: Вера");
		expect(Model.view(s, false).tooltip).toContain("Speaking: Вера");
		r = Model.handle(s, event({ topic: "activity", personaId: "max", activity: "speaking" }));
		expect(JSON.parse(r.send[0]).method).toBe("council.persona.list");
		s = Model.handle(
			r.state,
			reply(3, [
				{ id: "vera", name: "Вера" },
				{ id: "max", name: "Макс" },
			]),
		).state;
		expect(Model.view(s, true).label).toBe("Вера +1");
		s = Model.handle(s, event({ topic: "activity", personaId: "vera", activity: "idle" })).state;
		expect(Model.view(s, true).speaking).toEqual(["Макс"]);
		expect(Model.handle(s, "not json").state).toBe(s);
	});

	test("reconnect backoff 1 s doubling to 30 s", () => {
		expect([0, 1, 2, 5, 9].map(Model.reconnectDelay)).toEqual([1000, 2000, 4000, 30000, 30000]);
	});
});

const qsBinary = Bun.which("qs");
const OMARCHY_SHELL = "/usr/share/omarchy/shell";
let shell: ChildProcess | null = null;
let daemon: TestDaemon | null = null;
let tmp = "";

afterEach(async () => {
	if (shell && shell.exitCode === null) {
		const { promise, resolve } = Promise.withResolvers<void>();
		shell.once("exit", () => resolve());
		shell.kill("SIGTERM");
		await promise;
	}
	shell = null;
	await daemon?.stop();
	daemon = null;
	if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
	tmp = "";
});

interface ShellRun {
	views: View[];
	log: string[];
	/** Next view after the previous match satisfying `match`; QML prints views in order. */
	until(match: (v: View) => boolean, what: string): Promise<View>;
	/** First log line containing `text`. */
	line(text: string): Promise<string>;
}

async function startDaemonAndShell(configDir: string, env: Record<string, string> = {}): Promise<ShellRun> {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "council-qs-"));
	const runtimeDir = path.join(tmp, "run");
	const root = path.join(tmp, "council");
	fs.mkdirSync(runtimeDir, { mode: 0o700 });
	daemon = new TestDaemon({ runtimeDir, root, install: "main", logCalls: false });
	await daemon.start();

	const views: View[] = [];
	const log: string[] = [];
	let cursor = 0;
	const waiters = new Set<(line: string) => void>();
	shell = spawn(qsBinary as string, ["-p", configDir], {
		env: {
			PATH: process.env.PATH ?? "/usr/bin",
			HOME: tmp,
			XDG_RUNTIME_DIR: runtimeDir,
			OMP_COUNCIL_ROOT: root,
			COUNCIL_QS_PLUGIN_DIR: PLUGIN_DIR,
			QT_QPA_PLATFORM: "offscreen",
			LANG: "ru_RU.UTF-8",
			LC_ALL: "ru_RU.UTF-8",
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let buffer = "";
	const onData = (chunk: Buffer) => {
		buffer += chunk.toString();
		let nl = buffer.indexOf("\n");
		while (nl !== -1) {
			const text = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			log.push(text);
			const at = text.indexOf("VIEW ");
			if (at !== -1) views.push(JSON.parse(text.slice(at + 5)) as View);
			for (const w of waiters) w(text);
			nl = buffer.indexOf("\n");
		}
	};
	shell.stdout?.on("data", onData);
	shell.stderr?.on("data", onData);

	function wait<T>(check: () => T | undefined, what: string): Promise<T> {
		const now = check();
		if (now !== undefined) return Promise.resolve(now);
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const listener = () => {
			const value = check();
			if (value === undefined) return;
			waiters.delete(listener);
			clearTimeout(timer);
			resolve(value);
		};
		// Failure deadline only (never a fixed wait): success resolves on the QML log line itself.
		const timer = setTimeout(() => {
			waiters.delete(listener);
			reject(new Error(`timed out waiting for ${what}; log tail:\n${log.slice(-8).join("\n")}`));
		}, 15_000);
		waiters.add(listener);
		return promise;
	}

	return {
		views,
		log,
		until(match, what) {
			return wait(() => {
				const index = views.findIndex((v, i) => i >= cursor && match(v));
				if (index === -1) return undefined;
				cursor = index + 1;
				return views[index];
			}, what);
		},
		line(text) {
			return wait(() => log.find(l => l.includes(text)), text);
		},
	};
}

describe("bar indicator under Quickshell", () => {
	test.skipIf(!qsBinary)(
		"CouncilConnection follows the test daemon live and hides when it goes away",
		async () => {
			const run = await startDaemonAndShell(SHELL_DIR);
			const d = daemon as TestDaemon;
			// Connected: status.perception from the fixture (no call) says nothing is captured.
			await run.until(v => v.visible && !v.unknown && !v.screen && !v.mic, "online, nothing captured");
			d.emit({ topic: "perception_indicator", screen: true, mic: true });
			await run.until(v => v.screen && v.mic, "screen + mic captured");
			d.emit({ topic: "activity", personaId: "vera", activity: "speaking" });
			const speaking = await run.until(v => v.label === "Вера", "Вера speaking");
			expect(speaking.tooltip).toContain("Видит экран");
			expect(speaking.tooltip).toContain("Говорит: Вера");
			d.emit({ topic: "perception_indicator", screen: false, mic: true });
			await run.until(v => !v.screen && v.mic && v.label === "Вера", "screen released");

			await d.stop();
			daemon = null;
			await run.until(v => !v.visible && v.unknown, "hidden after the daemon went away");
			expect(run.log.some(l => l.includes("LOADERROR"))).toBe(false);
			// Initial hidden view, then online, captured, speaking, released, hidden again.
			expect(run.views.length).toBeGreaterThanOrEqual(6);
			expect(run.views[0]).toMatchObject({ visible: false, unknown: true });
		},
		60_000,
	);

	test.skipIf(!qsBinary || !fs.existsSync(path.join(OMARCHY_SHELL, "Ui", "WidgetButton.qml")))(
		"CouncilIndicator compiles against the installed Omarchy shell modules and renders the capture pills",
		async () => {
			// A private config with the installed qs.Commons / qs.Ui / services, never the user's running shell.
			const config = fs.mkdtempSync(path.join(os.tmpdir(), "council-qs-config-"));
			try {
				for (const dir of ["Commons", "Ui", "services"]) {
					fs.cpSync(path.join(OMARCHY_SHELL, dir), path.join(config, dir), { recursive: true });
				}
				fs.copyFileSync(path.join(SHELL_DIR, "widget-shell.qml"), path.join(config, "shell.qml"));
				const shot = path.resolve(import.meta.dir, "../../test-results/council-shots/bar-indicator.png");
				fs.mkdirSync(path.dirname(shot), { recursive: true });
				fs.rmSync(shot, { force: true });
				const run = await startDaemonAndShell(config, { COUNCIL_QS_SHOT: shot });
				const created = await run.line("CREATED ");
				expect(created).toContain("CREATED true");
				const d = daemon as TestDaemon;
				await run.line("WIDGET_ONLINE");
				d.emit({ topic: "perception_indicator", screen: true, mic: true });
				d.emit({ topic: "activity", personaId: "vera", activity: "speaking" });
				const saved = await run.line("SHOT ");
				expect(saved).toContain("SHOT ok");
				expect(fs.statSync(shot).size).toBeGreaterThan(500);
				expect(run.log.some(l => l.includes("LOADERROR"))).toBe(false);
			} finally {
				fs.rmSync(config, { recursive: true, force: true });
			}
		},
		60_000,
	);
});
