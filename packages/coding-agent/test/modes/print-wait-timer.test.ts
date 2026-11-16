import { afterEach, describe, expect, test, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import { RpcSessionSettleWatcher } from "../../src/modes/rpc/rpc-session-settle";
import type { ExtensionFactory } from "../../src/extensibility/extensions";
import { createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function retrySession(printWake: boolean, delayMs = 80, extensions: ExtensionFactory[] = []) {
	const root = TempDir.createSync("@print-wait-timer-");
	cleanups.push(() => root.removeSync());
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	let probes = 0;
	let resetAt = 0;
	let earlyRetry = false;
	const mock = createMockModel({
		handler: context => {
			const messages = JSON.stringify(context.messages);
			if (messages.includes("PAYLOAD_READY")) return { content: ["RETRY_FINISHED"] };
			if (messages.includes("Delay elapsed") || messages.includes("Wait timer elapsed")) {
				return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
			}
			if (messages.includes("Wake scheduled")) return { content: ["PAUSED_FOR_WAKE"] };
			if (messages.includes("HTTP 429")) {
				return { content: [{ type: "toolCall", name: "wait", arguments: { delayMs } }] };
			}
			return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
		},
	});
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry: new ModelRegistry(auth),
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"async.printWake": printWake,
			"compaction.enabled": false,
			"retry.enabled": false,
			"retry.maxDelayMs": 1_000,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		preloadedCustomToolPaths: [],
		extensions,
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		bindProcessState: false,
		toolNames: ["wait", "probe"],
		customTools: [
			{
				name: "probe",
				label: "Probe",
				description: "Read a resource after its reset",
				parameters: type({}),
				async execute() {
					probes++;
					if (probes === 1) {
						resetAt = Date.now() + delayMs;
						return { content: [{ type: "text" as const, text: "HTTP 429 Too Many Requests" }] };
					}
					earlyRetry = Date.now() < resetAt;
					return { content: [{ type: "text" as const, text: "PAYLOAD_READY" }] };
				},
			},
		],
	});
	cleanups.push(() => session.dispose());
	session.agent.streamFn = mock.stream;
	return { session, mock, probes: () => probes, earlyRetry: () => earlyRetry };
}

function captureOutput() {
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, callback?: (error?: Error) => void) => {
		stdout.push(String(chunk));
		callback?.();
		return true;
	}) as never);
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	}) as never);
	return { stdout, stderr };
}

describe("print-mode SDK timed retry", () => {
	test("print wake retains a timer whose delivery preflight overlaps the first turn ending", async () => {
		const { session, probes } = await retrySession(true, 1);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observed = Promise.withResolvers<boolean>();
		let preflighting = false;
		const send = session.sendCustomMessage.bind(session);
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
			preflighting = true;
			entered.resolve();
			await release.promise;
			return send(message, options);
		});
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			const dispatched = await prompt(text, options);
			// Force print mode's initial settle check into the delivery preflight window.
			await entered.promise;
			return dispatched;
		});
		const pending = session.hasPendingAsyncWork.bind(session);
		vi.spyOn(session, "hasPendingAsyncWork").mockImplementation(() => {
			const result = pending();
			if (preflighting) observed.resolve(result);
			return result;
		});
		const { stdout } = captureOutput();
		const run = runPrintMode(session, { mode: "text", messages: ["fetch and finish"] });
		try {
			expect(await observed.promise).toBe(true);
		} finally {
			release.resolve();
			await run;
		}
		expect(await run).toBe(0);
		expect(probes()).toBe(2);
		expect(stdout.join("")).toBe("RETRY_FINISHED\n");
	});

	test("the wake turn is terminal, runs session_stop and emits RPC session_settled", async () => {
		let stops = 0;
		const { session, probes } = await retrySession(false, 80, [
			pi => {
				pi.on("session_stop", () => {
					stops++;
				});
			},
		]);
		session.enableWakesAfterTurn();
		// Real timer phase exercises delivery across two SDK turns and RPC's macrotask settlement boundary.
		const settled = Promise.withResolvers<void>();
		const frames: unknown[] = [];
		const watcher = new RpcSessionSettleWatcher(session, frame => {
			frames.push(frame);
			settled.resolve();
		});
		const ends: Array<{ terminal: boolean | undefined; pending: boolean }> = [];
		session.subscribe(event => {
			watcher.observe(event);
			if (event.type === "agent_end")
				ends.push({ terminal: event.isTerminal, pending: session.hasPendingAsyncWork() });
		});
		await session.prompt("fetch and finish");
		while (session.hasPendingAsyncWork()) await session.settleAsyncWork();
		await session.waitForIdle();
		expect(probes()).toBe(2);
		expect(ends).toEqual([
			{ terminal: false, pending: true },
			{ terminal: true, pending: false },
		]);
		expect(stops).toBe(1);
		await settled.promise;
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("the drain references its keepalive and releases it when the pending timer is cancelled", async () => {
		const { session } = await retrySession(false);
		session.enableWakesAfterTurn();
		await session.getToolByName("wait")!.execute("pending", { delayMs: 10_000 });
		expect(session.hasPendingAsyncWork()).toBe(true);
		const intervals = vi.spyOn(globalThis, "setInterval");
		const clear = vi.spyOn(globalThis, "clearInterval");
		const drain = session.settleAsyncWork();
		const keepalive = intervals.mock.results.at(-1)?.value as NodeJS.Timeout;
		try {
			expect(keepalive.hasRef()).toBe(true);
		} finally {
			await session.dispose();
			await drain;
		}
		expect(clear).toHaveBeenCalledWith(keepalive);
		expect(session.hasPendingAsyncWork()).toBe(false);
		expect(session.canWakeAfterTurn).toBe(false);
	});

	test("a print process with no other work stays alive for the timer and prints the wake's answer", async () => {
		const child = Bun.spawn([process.execPath, `${import.meta.dir}/../fixtures/print-wait-timer.ts`], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ stdout, code, failure: stderr.includes("Error:") }).toEqual({
			stdout: "WOKE_BEFORE_EXIT\n",
			code: 0,
			failure: false,
		});
	});

	test("plan mode cannot promise an idle wake, even on an otherwise persistent host", async () => {
		const { session } = await retrySession(false);
		expect(session.canWakeAfterTurn).toBe(false);
		session.enableWakesAfterTurn();
		expect(session.canWakeAfterTurn).toBe(true);
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		expect(session.canWakeAfterTurn).toBe(false);
		const result = await session.getToolByName("wait")!.execute("plan-wait", { delayMs: 1 });
		expect(JSON.stringify(result)).toContain("held in-session");
		expect(session.hasPendingAsyncWork()).toBe(false);
	});

	test.each([false, true])(
		"printWake=%s completes one retry before disposing, rather than abandoning the cooldown",
		async printWake => {
			const { session, probes, earlyRetry } = await retrySession(printWake);
			const { stdout } = captureOutput();
			const ends: Array<{ pending: boolean; probes: number }> = [];
			session.subscribe(event => {
				if (event.type === "agent_end") ends.push({ pending: session.hasPendingAsyncWork(), probes: probes() });
			});
			expect(await runPrintMode(session, { mode: "text", messages: ["fetch and finish"] })).toBe(0);
			expect(probes()).toBe(2);
			expect(earlyRetry()).toBe(false);
			expect(stdout.join("")).toBe("RETRY_FINISHED\n");
			expect(session.isDisposed).toBe(true);
			expect(session.hasPendingAsyncWork()).toBe(false);
			if (printWake) {
				expect(ends[0]).toEqual({ pending: true, probes: 1 });
				expect(ends[1]).toEqual({ pending: false, probes: 2 });
				expect(ends).toHaveLength(2);
			} else {
				expect(ends).toEqual([{ pending: false, probes: 2 }]);
			}
		},
	);

	test("max-time cancels a pending wake, without a retry or a dangling keepalive", async () => {
		const { session, probes } = await retrySession(true, 500);
		const { stdout, stderr } = captureOutput();
		expect(await runPrintMode(session, { mode: "text", messages: ["fetch"], deadline: Date.now() + 80 })).toBe(1);
		expect(probes()).toBe(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("--max-time reached");
		expect(session.hasPendingAsyncWork()).toBe(false);
		expect(session.isDisposed).toBe(true);
	});
});
