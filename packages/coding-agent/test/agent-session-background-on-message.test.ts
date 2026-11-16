/**
 * Contract (responsive foreground): a message sent to a session that sits
 * inside a foreground tool call never kills that call and never waits behind
 * it when the call can be moved. A shell command is handed to the background
 * as a named job — same process, same output capture — the model reads the
 * message at once, and the command's result arrives later exactly once. A
 * call that cannot be moved keeps running and the message follows it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentEvent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const OWNER = "Main";
const BASH_CALL = "call-shell";
/** The reply a moved call must give well before the command itself could end. */
const MOVE_BOUND_MS = 2_000;

interface Harness {
	session: AgentSession;
	manager: AsyncJobManager;
	mock: MockModel;
	marker: string;
	/** Shell command: writes its own pid to the marker, runs `seconds`, prints a tail line, exits `exitCode`. */
	command(seconds: number, exitCode?: number): string;
	events: AgentEvent[];
	toolEnded(toolCallId: string): Promise<Extract<AgentEvent, { type: "tool_execution_end" }>>;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function readPid(marker: string): Promise<number> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		try {
			const pid = Number.parseInt(await Bun.file(marker).text(), 10);
			if (Number.isInteger(pid) && pid > 0) return pid;
		} catch {}
		await Bun.sleep(20);
	}
	throw new Error("the command never wrote its pid");
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block?.type === "text" ? String(block.text) : "")).join("\n");
}

function asyncResults(session: AgentSession): CustomMessage[] {
	return session.agent.state.messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === "async-result",
	);
}

/** Index of the first message of `role` whose text holds `needle` in the context of model call `call`. */
function indexInCall(mock: MockModel, call: number, role: string, needle: string): number {
	return mock.calls[call].context.messages.findIndex(
		message => message.role === role && text(message.content).includes(needle),
	);
}

describe("a message for a session inside a foreground tool call", () => {
	let session: AgentSession | undefined;
	let manager: AsyncJobManager | undefined;
	let authStorage: AuthStorage | undefined;
	let temp: TempDir | undefined;
	const pids: number[] = [];

	afterEach(async () => {
		for (const pid of pids.splice(0)) {
			if (isAlive(pid)) process.kill(pid, "SIGKILL");
		}
		await session?.dispose();
		session = undefined;
		await manager?.dispose({ timeoutMs: 1_000 });
		manager = undefined;
		authStorage?.close();
		authStorage = undefined;
		AsyncJobManager.resetForTests();
		await temp?.remove();
		temp = undefined;
	});

	async function createHarness(overrides: Record<string, unknown>, extraTools: AgentTool[] = []): Promise<Harness> {
		temp = await TempDir.create("@background-on-message-");
		const cwd = temp.path();
		const marker = path.join(cwd, "pid.marker");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["idle"] }) });
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const store = SessionManager.inMemory(cwd);
		store.adoptArtifactManager(new ArtifactManager(path.join(cwd, "artifacts")));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"bashInterceptor.enabled": false,
			// Only a message may move the command: the time threshold is out of reach.
			"bash.autoBackground.thresholdMs": 600_000,
			...overrides,
		} as Parameters<typeof Settings.isolated>[0]);
		const toolSession: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getAgentId: () => OWNER,
			getSessionId: () => "background-on-message",
			// Read when a call runs, after the session below exists.
			getMultitaskModeState: () => created.getMultitaskModeState(),
			allocateOutputArtifact: toolType => store.allocateArtifactPath(toolType),
			asyncJobManager: manager,
			settings,
		};
		const tools: AgentTool[] = [new BashTool(toolSession) as unknown as AgentTool, ...extraTools];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools },
			convertToLlm,
			streamFn: mock.stream,
			// The production host hands every call the loop's context, which carries
			// the cooperative signal raised when a message is queued mid-batch.
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		});
		const created = new AgentSession({
			agent,
			sessionManager: store,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			agentId: OWNER,
			asyncJobManager: manager,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		session = created;
		const events: AgentEvent[] = [];
		const endWaiters = new Map<string, (event: Extract<AgentEvent, { type: "tool_execution_end" }>) => void>();
		const ended = new Map<string, Extract<AgentEvent, { type: "tool_execution_end" }>>();
		created.subscribe(event => {
			events.push(event as AgentEvent);
			if (event.type !== "tool_execution_end") return;
			ended.set(event.toolCallId, event);
			endWaiters.get(event.toolCallId)?.(event);
		});
		return {
			session: created,
			manager,
			mock,
			marker,
			events,
			command: (seconds, exitCode = 0) =>
				`sh -c 'echo $$ > ${JSON.stringify(marker)}; exec sleep ${seconds}'; echo tail-line-of-output; exit ${exitCode}`,
			toolEnded: toolCallId => {
				const seen = ended.get(toolCallId);
				if (seen) return Promise.resolve(seen);
				const { promise, resolve } = Promise.withResolvers<Extract<AgentEvent, { type: "tool_execution_end" }>>();
				endWaiters.set(toolCallId, resolve);
				return promise;
			},
		};
	}

	const script = (mock: MockModel, ...responses: MockHandler[]): void => {
		for (const response of responses) mock.push(response);
	};

	const shellCall = (command: string) => ({
		content: [{ type: "toolCall" as const, id: BASH_CALL, name: "bash", arguments: { command } }],
	});

	it("moves a running shell command to the background, reads the message at once and delivers the result once", async () => {
		const h = await createHarness({});
		script(h.mock, shellCall(h.command(3)), { content: ["reading your message"] }, { content: ["command finished"] });
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);

		const sentAt = Date.now();
		await h.session.prompt("translate this instead", { streamingBehavior: "steer" });
		const end = await withTimeout(h.toolEnded(BASH_CALL), MOVE_BOUND_MS, "the call did not return after the message");
		expect(Date.now() - sentAt).toBeLessThan(MOVE_BOUND_MS);

		// The call's reply names the background job and says its output arrives when it finishes.
		const jobId = end.result.details?.async?.jobId as string | undefined;
		expect(jobId).toBeTruthy();
		expect(end.isError).toBe(false);
		expect(end.result.details?.async?.state).toBe("running");
		const reply = text(end.result.content);
		expect(reply).toContain(jobId!);
		expect(reply).toMatch(/keeps running/);
		expect(reply).toMatch(/the moment it finishes/);

		// Same process, still alive: nothing was killed or restarted.
		expect(isAlive(pid)).toBe(true);
		expect(h.manager.getJob(jobId!)?.status).toBe("running");

		await run;
		// The very next model call holds the call's reply and then the user's message.
		const replyAt = indexInCall(h.mock, 1, "toolResult", jobId!);
		const messageAt = indexInCall(h.mock, 1, "user", "translate this instead");
		expect(replyAt).toBeGreaterThanOrEqual(0);
		expect(messageAt).toBeGreaterThan(replyAt);
		expect(isAlive(pid)).toBe(true);
		expect(asyncResults(h.session)).toHaveLength(0);

		await h.manager.getJob(jobId!)?.promise;
		await h.session.settleAsyncWork();
		await h.session.waitForIdle();

		// Exactly one delivery, carrying the output the command printed after the move.
		const delivered = asyncResults(h.session);
		expect(delivered).toHaveLength(1);
		expect(text(delivered[0].content)).toContain(jobId!);
		expect(text(delivered[0].content)).toContain("tail-line-of-output");
		expect(h.manager.getJob(jobId!)?.status).toBe("completed");
		expect(isAlive(pid)).toBe(false);
		const lastCall = h.mock.calls.length - 1;
		const seenByModel = h.mock.calls[lastCall].context.messages.filter(message =>
			text(message.content).includes("tail-line-of-output"),
		);
		expect(seenByModel).toHaveLength(1);
	}, 20_000);

	it("moves nothing when Multitask is off and the setting is off", async () => {
		const h = await createHarness({ "async.backgroundOnUserMessage": false });
		script(h.mock, shellCall(h.command(1.5)), { content: ["now reading"] });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);
		await h.session.prompt("translate this instead", { streamingBehavior: "steer" });
		const early = await Promise.race([
			h.toolEnded(BASH_CALL).then(() => "ended"),
			Bun.sleep(600).then(() => "running"),
		]);
		expect(early).toBe("running");

		const end = await h.toolEnded(BASH_CALL);
		// The call waited for the command and carries its whole output.
		expect(end.result.details?.async).toBeUndefined();
		expect(text(end.result.content)).toContain("tail-line-of-output");
		await run;
		const resultAt = indexInCall(h.mock, 1, "toolResult", "tail-line-of-output");
		const messageAt = indexInCall(h.mock, 1, "user", "translate this instead");
		expect(resultAt).toBeGreaterThanOrEqual(0);
		expect(messageAt).toBeGreaterThan(resultAt);
		await h.session.settleAsyncWork();
		expect(asyncResults(h.session)).toHaveLength(0);
		expect(h.manager.getAllJobs()).toHaveLength(0);
	}, 20_000);

	it("moves a shell command in Multitask even when timed auto-background is disabled", async () => {
		const h = await createHarness({ "bash.autoBackground.enabled": false });
		script(h.mock, shellCall(h.command(3)), { content: ["reading your message"] }, { content: ["command finished"] });
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);
		await h.session.prompt("translate this instead", { streamingBehavior: "steer" });
		const end = await withTimeout(h.toolEnded(BASH_CALL), MOVE_BOUND_MS, "the call did not return after the message");
		const jobId = end.result.details?.async?.jobId as string | undefined;
		expect(jobId).toBeTruthy();
		expect(isAlive(pid)).toBe(true);
		await run;
		expect(indexInCall(h.mock, 1, "user", "translate this instead")).toBeGreaterThanOrEqual(0);
		await h.manager.getJob(jobId!)?.promise;
		await h.session.settleAsyncWork();
		await h.session.waitForIdle();
		expect(asyncResults(h.session)).toHaveLength(1);
		expect(text(asyncResults(h.session)[0].content)).toContain("tail-line-of-output");
	}, 20_000);

	it("leaves a call that cannot be moved running and delivers the message after it", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signalAborted = false;
		const schema = type({});
		const fixed: AgentTool<typeof schema> = {
			name: "fixed",
			label: "Fixed",
			description: "Work that owns its call",
			parameters: schema,
			async execute(_id, _params, signal) {
				started.resolve();
				await release.promise;
				signalAborted = signal?.aborted === true;
				return { content: [{ type: "text", text: "fixed-work-finished" }], details: {} };
			},
		};
		const h = await createHarness({}, [fixed as unknown as AgentTool]);
		script(
			h.mock,
			{ content: [{ type: "toolCall", id: "call-fixed", name: "fixed", arguments: {} }] },
			{ content: ["now reading"] },
		);
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("do the fixed work");
		await withTimeout(started.promise, 5_000, "the tool did not start");
		await h.session.prompt("translate this instead", { streamingBehavior: "steer" });
		const early = await Promise.race([
			h.toolEnded("call-fixed").then(() => "ended"),
			Bun.sleep(600).then(() => "running"),
		]);
		expect(early).toBe("running");
		expect(h.mock.calls).toHaveLength(1);

		release.resolve();
		const end = await h.toolEnded("call-fixed");
		expect(end.isError).toBe(false);
		expect(signalAborted).toBe(false);
		await run;
		const resultAt = indexInCall(h.mock, 1, "toolResult", "fixed-work-finished");
		const messageAt = indexInCall(h.mock, 1, "user", "translate this instead");
		expect(resultAt).toBeGreaterThanOrEqual(0);
		expect(messageAt).toBeGreaterThan(resultAt);
		expect(h.manager.getAllJobs()).toHaveLength(0);
	}, 20_000);

	it("moves the command once when two messages arrive while it runs", async () => {
		const h = await createHarness({});
		script(h.mock, shellCall(h.command(2.5)), { content: ["first read"] }, { content: ["second read"] });
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);
		await h.session.prompt("first correction", { streamingBehavior: "steer" });
		await h.session.prompt("second correction", { streamingBehavior: "steer" });
		const end = await withTimeout(h.toolEnded(BASH_CALL), MOVE_BOUND_MS, "the call did not return after the message");
		const jobId = end.result.details?.async?.jobId as string | undefined;
		expect(jobId).toBeTruthy();
		await run;

		// One job for the one command, and both messages reached the model.
		expect(h.manager.getAllJobs().map(job => job.id)).toEqual([jobId!]);
		expect(h.events.filter(event => event.type === "tool_execution_end")).toHaveLength(1);
		const sent = JSON.stringify(h.mock.calls.at(-1)?.context.messages);
		expect(sent).toContain("first correction");
		expect(sent).toContain("second correction");
		expect(isAlive(pid)).toBe(true);

		await h.manager.getJob(jobId!)?.promise;
		await h.session.settleAsyncWork();
		await h.session.waitForIdle();
		expect(asyncResults(h.session)).toHaveLength(1);
	}, 20_000);

	it("still stops a foreground command on abort", async () => {
		const h = await createHarness({});
		script(h.mock, shellCall(h.command(30)));
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);
		await h.session.abort();
		await run.catch(() => undefined);

		const end = await withTimeout(h.toolEnded(BASH_CALL), 5_000, "the aborted call never ended");
		expect(end.isError).toBe(true);
		expect(end.result.details?.async).toBeUndefined();
		const deadline = Date.now() + 5_000;
		while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(25);
		expect(isAlive(pid)).toBe(false);
		await h.session.settleAsyncWork();
		expect(h.manager.getRunningJobs()).toHaveLength(0);
		expect(asyncResults(h.session)).toHaveLength(0);
	}, 20_000);

	it("reports a moved command that fails as failed", async () => {
		const h = await createHarness({});
		script(
			h.mock,
			shellCall(h.command(1.5, 7)),
			{ content: ["reading your message"] },
			{ content: ["saw the failure"] },
		);
		h.session.setMultitaskModeState({ enabled: true });

		const run = h.session.prompt("run the simulation");
		const pid = await readPid(h.marker);
		pids.push(pid);
		await h.session.prompt("translate this instead", { streamingBehavior: "steer" });
		const end = await withTimeout(h.toolEnded(BASH_CALL), MOVE_BOUND_MS, "the call did not return after the message");
		const jobId = end.result.details?.async?.jobId as string | undefined;
		expect(jobId).toBeTruthy();
		await run;

		await h.manager.getJob(jobId!)?.promise;
		await h.session.settleAsyncWork();
		await h.session.waitForIdle();
		expect(h.manager.getJob(jobId!)?.status).toBe("failed");
		const delivered = asyncResults(h.session);
		expect(delivered).toHaveLength(1);
		// The delivery carries the failure: the status the card draws and the exit code the model reads.
		const details = delivered[0].details as { jobs: Array<{ jobId: string; status?: string }> };
		expect(details.jobs).toEqual([expect.objectContaining({ jobId, status: "failed" })]);
		const body = text(delivered[0].content);
		expect(body).toContain("tail-line-of-output");
		expect(body).toContain("exited with code 7");
	}, 20_000);
});
