import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, SessionNotification } from "@oh-my-pi/pi-utils/acp";

const MODEL: Model = buildModel({
	id: "test-model",
	name: "Test Model",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4_096,
});

function assistantMessage(text: string, stopReason: "stop" | "error" | "aborted" = "stop") {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: MODEL.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

type PromptMode = "autonomous" | "ordinary";

class FakeAgentSession {
	readonly sessionManager: SessionManager;
	readonly sessionId: string;
	readonly agent: { sessionId: string; waitForIdle: () => Promise<void> };
	readonly model = MODEL;
	readonly thinkingLevel = undefined;
	readonly customCommands: [] = [];
	readonly extensionRunner = undefined;
	readonly settings = Settings.isolated({});
	readonly skillsSettings = { enableSkillCommands: true };
	readonly skills: [] = [];
	readonly systemPrompt = "system";
	isStreaming = false;
	queuedMessageCount = 0;
	pendingAsyncWork = false;
	settleAsyncWorkGate = Promise.withResolvers<void>();
	clientBridge: unknown;
	#listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		cwd: string,
		readonly promptMode: PromptMode,
	) {
		this.sessionManager = SessionManager.create(cwd);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = { sessionId: this.sessionId, waitForIdle: async () => {} };
	}

	get sessionName(): string {
		return `Session ${this.sessionId}`;
	}

	get modelRegistry(): { getApiKey: () => Promise<string> } {
		return { getApiKey: async () => "test-key" };
	}

	getAvailableModels(): Model[] {
		return [MODEL];
	}

	getAvailableEffortSelectors(): ReadonlyArray<string> {
		return ["off", "auto", "low"];
	}

	getAvailableThinkingLevels(): ReadonlyArray<string> {
		return ["low"];
	}

	setThinkingLevel(): void {}
	async setModel(): Promise<void> {}
	setSlashCommands(): void {}
	setUsageFallbackConfirmer(): void {}
	async refreshSkillsAndCommands(): Promise<void> {}
	subscribeCommandMetadataChanged(): () => void {
		return () => {};
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	async prompt(): Promise<boolean> {
		this.isStreaming = true;
		const initial = assistantMessage(this.promptMode === "autonomous" ? "Background work queued." : "Complete.");
		this.emit({
			type: "message_update",
			message: initial,
			assistantMessageEvent: { type: "text_delta", delta: initial.content[0].text },
		} as AgentSessionEvent);
		this.sessionManager.appendMessage(initial);
		if (this.promptMode === "autonomous") {
			this.pendingAsyncWork = true;
			this.emit({
				type: "agent_end",
				messages: [initial],
				isTerminal: false,
				awaitingAsyncWork: true,
			} as AgentSessionEvent);
		} else {
			this.emit({ type: "agent_end", messages: [initial], isTerminal: true } as AgentSessionEvent);
		}
		this.isStreaming = false;
		return true;
	}

	emitAutonomousCompletion(): void {
		this.isStreaming = true;
		const final = assistantMessage("Late autonomous answer preserved.");
		this.emit({
			type: "tool_execution_start",
			toolCallId: "late-tool",
			toolName: "bash",
			args: { command: "verify" },
		} as AgentSessionEvent);
		this.emit({
			type: "tool_execution_end",
			toolCallId: "late-tool",
			toolName: "bash",
			isError: false,
			result: { content: [{ type: "text", text: "verified" }] },
		} as AgentSessionEvent);
		this.emit({
			type: "message_update",
			message: final,
			assistantMessageEvent: { type: "text_delta", delta: final.content[0].text },
		} as AgentSessionEvent);
		this.sessionManager.appendMessage(final);
		this.pendingAsyncWork = false;
		this.emit({ type: "agent_end", messages: [final], isTerminal: true } as AgentSessionEvent);
		this.isStreaming = false;
		this.settleAsyncWorkGate.resolve();
	}

	cancelAutonomousWake(): void {
		this.pendingAsyncWork = false;
		this.settleAsyncWorkGate.resolve();
	}

	hasPendingAsyncWork(): boolean {
		return this.pendingAsyncWork;
	}

	async settleAsyncWork(): Promise<void> {
		await this.settleAsyncWorkGate.promise;
	}

	async waitForIdle(): Promise<void> {}
	async drainAsyncJobDeliveriesForAcp(): Promise<boolean> {
		return false;
	}
	async abort(): Promise<void> {
		this.isStreaming = false;
	}
	async refreshMCPTools(): Promise<void> {}
	getContextUsage(): undefined {
		return undefined;
	}
	async switchSession(): Promise<boolean> {
		return false;
	}
	async dispose(): Promise<void> {
		await this.sessionManager.close();
	}
	async reload(): Promise<void> {}
	async newSession(): Promise<boolean> {
		return false;
	}
	async branch(): Promise<{ cancelled: boolean }> {
		return { cancelled: false };
	}
	async navigateTree(): Promise<{ cancelled: boolean }> {
		return { cancelled: false };
	}
	getActiveToolNames(): string[] {
		return [];
	}
	getAllToolNames(): string[] {
		return [];
	}
	setActiveToolsByName(): void {}
	setClientBridge(bridge: unknown): void {
		this.clientBridge = bridge;
	}
	setMcpServerInstructionsSource(): void {}
	registerSessionChangeCallback(): () => void {
		return () => {};
	}
	getPlanModeState(): undefined {
		return undefined;
	}
	setPlanModeState(): void {}
	setPlanProposalHandler(): void {}
	setPlanReferencePath(): void {}
	getMultitaskModeState(): undefined {
		return undefined;
	}
	setMultitaskModeState(): void {}
	getPsiModeState(): undefined {
		return undefined;
	}
	setPsiModeState(): void {}
	async sendCustomMessage(): Promise<void> {}
	async sendUserMessage(): Promise<void> {}
	async compact(): Promise<void> {}
	async fork(): Promise<boolean> {
		return false;
	}
	isFastModeEnabled(): boolean {
		return false;
	}
	isUltrafastModeEnabled(): boolean {
		return false;
	}
}

type WireEntry =
	| { kind: "update"; notification: SessionNotification }
	| { kind: "prompt_response"; stopReason: string; label?: string };

type Harness = {
	agent: AcpAgent;
	wire: WireEntry[];
	sessions: FakeAgentSession[];
	cwd: string;
	abortController: AbortController;
	terminalBoundary: Promise<SessionNotification>;
};

const cleanupRoots: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterEach(async () => {
	if (originalAgentDir) setAgentDir(originalAgentDir);
	else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	resetSettingsForTest();
	for (const root of cleanupRoots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

async function createHarness(mode: PromptMode): Promise<Harness> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-autonomous-"));
	cleanupRoots.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "cwd");
	await fs.promises.mkdir(agentDir, { recursive: true });
	await fs.promises.mkdir(cwd, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });

	const wire: WireEntry[] = [];
	const sessions: FakeAgentSession[] = [];
	const abortController = new AbortController();
	const terminalBoundary = Promise.withResolvers<SessionNotification>();
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			const snapshot = structuredClone(notification);
			wire.push({ kind: "update", notification: snapshot });
			const state = autonomousMeta(snapshot)?.state;
			if (state && state !== "running") terminalBoundary.resolve(snapshot);
		},
		extNotification: async () => {},
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const initial = new FakeAgentSession(cwd, mode);
	const factory = async (nextCwd: string) => {
		const session = new FakeAgentSession(nextCwd, mode);
		sessions.push(session);
		return { session: session as unknown as AgentSession, setToolUIContext: () => {} };
	};
	const agent = new AcpAgent(connection, factory, initial as unknown as AgentSession);
	await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
	return { agent, wire, sessions, cwd, abortController, terminalBoundary: terminalBoundary.promise };
}

function autonomousMeta(
	notification: SessionNotification,
): { version: number; id: string; state: "running" | "finished" | "failed" | "cancelled"; note: string } | undefined {
	return (notification.update._meta as { omp?: { autonomousTurn?: unknown } } | undefined)?.omp?.autonomousTurn as
		| { version: number; id: string; state: "running" | "finished" | "failed" | "cancelled"; note: string }
		| undefined;
}

async function submitPrompt(harness: Harness, sessionId: string): Promise<void> {
	const response = await harness.agent.prompt({
		sessionId,
		prompt: [{ type: "text", text: "run async work" }],
	});
	harness.wire.push({ kind: "prompt_response", stopReason: response.stopReason });
}

describe("ACP autonomous turns", () => {
	it("orders one autonomous continuation after the prompt response", async () => {
		const harness = await createHarness("autonomous");
		const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		const session = harness.sessions[0]!;

		await submitPrompt(harness, created.sessionId);
		const runningIndex = harness.wire.findIndex(
			entry => entry.kind === "update" && autonomousMeta(entry.notification)?.state === "running",
		);
		const responseIndex = harness.wire.findIndex(entry => entry.kind === "prompt_response");
		expect(runningIndex).toBeGreaterThanOrEqual(0);
		expect(responseIndex).toBeGreaterThan(runningIndex);

		session.emitAutonomousCompletion();
		await harness.terminalBoundary;
		const lateIndices = harness.wire.flatMap((entry, index) => {
			if (entry.kind !== "update" || autonomousMeta(entry.notification)?.state !== "running") return [];
			const kind = entry.notification.update.sessionUpdate;
			return kind === "tool_call" || kind === "tool_call_update" || kind === "agent_message_chunk" ? [index] : [];
		});
		const terminalIndices = harness.wire.flatMap((entry, index) => {
			if (entry.kind !== "update") return [];
			const state = autonomousMeta(entry.notification)?.state;
			return state && state !== "running" ? [index] : [];
		});
		const ids = harness.wire.flatMap(entry => {
			if (entry.kind !== "update") return [];
			const meta = autonomousMeta(entry.notification);
			return meta ? [meta.id] : [];
		});

		expect(lateIndices.length).toBeGreaterThanOrEqual(3);
		expect(Math.min(...lateIndices)).toBeGreaterThan(responseIndex);
		expect(terminalIndices).toHaveLength(1);
		expect(terminalIndices[0]).toBeGreaterThan(Math.max(...lateIndices));
		expect(new Set(ids).size).toBe(1);
		expect(
			harness.wire.some(
				entry =>
					entry.kind === "update" &&
					entry.notification.update.sessionUpdate === "agent_message_chunk" &&
					entry.notification.update.content.type === "text" &&
					entry.notification.update.content.text === "Late autonomous answer preserved.",
			),
		).toBe(true);
		expect(harness.wire[terminalIndices[0]!]!.kind).toBe("update");
		harness.abortController.abort();
	});

	it("cancels a continuation whose background wake is suppressed", async () => {
		const harness = await createHarness("autonomous");
		const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		const session = harness.sessions[0]!;

		await submitPrompt(harness, created.sessionId);
		expect(
			harness.wire.some(entry => entry.kind === "update" && autonomousMeta(entry.notification)?.state === "running"),
		).toBe(true);
		session.cancelAutonomousWake();
		await harness.terminalBoundary;

		const autonomous = harness.wire.flatMap(entry => {
			if (entry.kind !== "update") return [];
			const meta = autonomousMeta(entry.notification);
			return meta ? [{ update: entry.notification.update, meta }] : [];
		});
		expect(autonomous.filter(item => item.meta.state === "cancelled")).toHaveLength(1);
		expect(autonomous.some(item => item.update.sessionUpdate === "agent_message_chunk")).toBe(false);
		harness.abortController.abort();
	});

	it("does not annotate an ordinary terminal prompt", async () => {
		const harness = await createHarness("ordinary");
		const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });

		await submitPrompt(harness, created.sessionId);
		expect(
			harness.wire.some(entry => entry.kind === "update" && autonomousMeta(entry.notification) !== undefined),
		).toBe(false);
		harness.abortController.abort();
	});
});

type RealHarness = {
	acp: AcpAgent;
	session: AgentSession;
	manager: AsyncJobManager;
	wire: WireEntry[];
	cwd: string;
	getCallCount(): number;
	waitForCall(call: number): Promise<void>;
	bootstrapReady: Promise<void>;
	runningBoundary: Promise<SessionNotification>;
	terminalBoundary: Promise<SessionNotification>;
	dispose(): Promise<void>;
};

type RealHandler = (call: number, manager: AsyncJobManager) => MockResponse | Promise<MockResponse>;

async function createRealHarness(
	handler: RealHandler,
	beforeUpdate?: (notification: SessionNotification, callCount: number) => Promise<void> | void,
): Promise<RealHarness> {
	const temp = await TempDir.create("@acp-real-autonomous-");
	const agentDir = temp.join("agent");
	await fs.promises.mkdir(agentDir, { recursive: true });
	setAgentDir(agentDir);

	const manager = new AsyncJobManager({});
	AsyncJobManager.setInstance(manager);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	let callCount = 0;
	const callWaiters = new Map<number, PromiseWithResolvers<void>>();
	const mock = createMockModel({
		handler: async () => {
			callCount++;
			callWaiters.get(callCount)?.resolve();
			return await handler(callCount, manager);
		},
	});
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(temp.path()),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage, temp.join("models.yml")),
		agentId: "Lead",
		asyncJobManager: manager,
	});

	const wire: WireEntry[] = [];
	const runningBoundary = Promise.withResolvers<SessionNotification>();
	const terminalBoundary = Promise.withResolvers<SessionNotification>();
	const bootstrapReady = Promise.withResolvers<void>();
	const abortController = new AbortController();
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			await beforeUpdate?.(notification, callCount);
			const snapshot = structuredClone(notification);
			wire.push({ kind: "update", notification: snapshot });
			const state = autonomousMeta(snapshot)?.state;
			if (snapshot.update.sessionUpdate === "session_info_update" && !state && callCount === 0) {
				bootstrapReady.resolve();
			}
			if (state === "running" && snapshot.update.sessionUpdate === "session_info_update") {
				runningBoundary.resolve(snapshot);
			} else if (state && state !== "running") {
				terminalBoundary.resolve(snapshot);
			}
		},
		extNotification: async () => {},
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(connection, async () => session);
	await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
	let disposed = false;
	return {
		acp,
		session,
		manager,
		wire,
		cwd: temp.path(),
		getCallCount: () => callCount,
		waitForCall: call => {
			if (callCount >= call) return Promise.resolve();
			let waiter = callWaiters.get(call);
			if (!waiter) {
				waiter = Promise.withResolvers<void>();
				callWaiters.set(call, waiter);
			}
			return waiter.promise;
		},
		runningBoundary: runningBoundary.promise,
		bootstrapReady: bootstrapReady.promise,
		terminalBoundary: terminalBoundary.promise,
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			abortController.abort();
			await acp.dispose();
			authStorage.close();
			AsyncJobManager.resetForTests();
			await temp[Symbol.asyncDispose]();
		},
	};
}

async function submitRealPrompt(harness: RealHarness, sessionId: string, label: string): Promise<void> {
	const response = await harness.acp.prompt({
		sessionId,
		prompt: [{ type: "text", text: label }],
	});
	harness.wire.push({ kind: "prompt_response", stopReason: response.stopReason, label });
}

function autonomousUpdates(harness: RealHarness): Array<{
	index: number;
	notification: SessionNotification;
	meta: NonNullable<ReturnType<typeof autonomousMeta>>;
}> {
	return harness.wire.flatMap((entry, index) => {
		if (entry.kind !== "update") return [];
		const meta = autonomousMeta(entry.notification);
		return meta ? [{ index, notification: entry.notification, meta }] : [];
	});
}

function assistantChunks(harness: RealHarness, text: string): SessionNotification[] {
	return harness.wire.flatMap(entry => {
		if (
			entry.kind !== "update" ||
			entry.notification.update.sessionUpdate !== "agent_message_chunk" ||
			entry.notification.update.content.type !== "text" ||
			entry.notification.update.content.text !== text
		) {
			return [];
		}
		return [entry.notification];
	});
}

function registerGatedJob(manager: AsyncJobManager, id: string, gate: Promise<void>, result: string): void {
	manager.register(
		"task",
		id,
		async ({ signal }) => {
			const deferred = Promise.withResolvers<string>();
			const abort = () => deferred.reject(signal.reason ?? new Error("cancelled"));
			if (signal.aborted) {
				abort();
				return await deferred.promise;
			}
			signal.addEventListener("abort", abort, { once: true });
			void gate.then(() => {
				signal.removeEventListener("abort", abort);
				deferred.resolve(result);
			}, deferred.reject);
			return await deferred.promise;
		},
		{ id, ownerId: "Lead" },
	);
}

describe("ACP autonomous turns with a real AgentSession", () => {
	it("keeps agent-initiated wakes enabled across two async cycles", async () => {
		const job1 = Promise.withResolvers<void>();
		const job2 = Promise.withResolvers<void>();
		const harness = await createRealHarness((call, manager) => {
			if (call === 1) {
				registerGatedJob(manager, "ApprovalMerge1", job1.promise, "MERGED_1_OK");
				return { content: ["Started background job 1."] };
			}
			if (call === 2) {
				registerGatedJob(manager, "ApprovalMerge2", job2.promise, "MERGED_2_OK");
				return { content: ["Wake 1 started background job 2."] };
			}
			return { content: ["Final autonomous answer after 2 cycles!"] };
		});
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await submitRealPrompt(harness, created.sessionId, "run two background cycles");
			job2.resolve();
			job1.resolve();
			const terminal = await harness.terminalBoundary;

			expect(harness.getCallCount()).toBe(3);
			expect(autonomousMeta(terminal)?.state).toBe("finished");
			expect(new Set(autonomousUpdates(harness).map(update => update.meta.id)).size).toBe(1);
		} finally {
			job1.resolve();
			job2.resolve();
			await harness.dispose();
		}
	});

	it("does not duplicate final text after a real message_end", async () => {
		const job = Promise.withResolvers<void>();
		const finalText = "Final autonomous answer exactly once.";
		const harness = await createRealHarness((call, manager) => {
			if (call === 1) {
				registerGatedJob(manager, "ApprovalMerge", job.promise, "MERGED_OK");
				return { content: ["Started background job."] };
			}
			return { content: [finalText] };
		});
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await submitRealPrompt(harness, created.sessionId, "run background work");
			harness.session.setClientBridge({ deferAgentInitiatedTurns: false } as ClientBridge);
			job.resolve();
			expect(autonomousMeta(await harness.terminalBoundary)?.state).toBe("finished");
			expect(assistantChunks(harness, finalText)).toHaveLength(1);
		} finally {
			job.resolve();
			await harness.dispose();
		}
	});

	it("claims the autonomous boundary before backpressured end-of-turn updates", async () => {
		const job = Promise.withResolvers<void>();
		const outputBlocked = Promise.withResolvers<void>();
		const releaseOutput = Promise.withResolvers<void>();
		let blocked = false;
		const harness = await createRealHarness(
			(call, manager) => {
				if (call === 1) {
					registerGatedJob(manager, "ImmediateWake", job.promise, "WAKE_NOW");
					return { content: ["Started immediate background work."] };
				}
				return { content: ["Late text under backpressure."] };
			},
			async (notification, callCount) => {
				if (
					!blocked &&
					callCount === 1 &&
					notification.update.sessionUpdate === "session_info_update" &&
					autonomousMeta(notification) === undefined
				) {
					blocked = true;
					outputBlocked.resolve();
					await releaseOutput.promise;
				}
			},
		);
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await harness.bootstrapReady;
			const prompt = submitRealPrompt(harness, created.sessionId, "race the background wake");
			await outputBlocked.promise;
			job.resolve();
			const settle = harness.session.settleAsyncWork();
			await harness.waitForCall(2);
			releaseOutput.resolve();
			await prompt;
			await settle;
			await harness.terminalBoundary;

			const runningIndex = autonomousUpdates(harness).find(
				update =>
					update.meta.state === "running" && update.notification.update.sessionUpdate === "session_info_update",
			)?.index;
			const responseIndex = harness.wire.findIndex(
				entry => entry.kind === "prompt_response" && entry.label === "race the background wake",
			);
			const late = assistantChunks(harness, "Late text under backpressure.");
			const lateIndex = harness.wire.findIndex(entry => entry.kind === "update" && entry.notification === late[0]);
			const terminalIndex = autonomousUpdates(harness).find(update => update.meta.state !== "running")?.index;
			expect(runningIndex).toBeDefined();
			expect(runningIndex!).toBeLessThan(responseIndex);
			expect(responseIndex).toBeLessThan(lateIndex);
			expect(late.every(update => autonomousMeta(update)?.state === "running")).toBe(true);
			expect(lateIndex).toBeLessThan(terminalIndex!);
		} finally {
			releaseOutput.resolve();
			job.resolve();
			await harness.dispose();
		}
	});

	it("rejects a prompt before subscribing during an autonomous wake", async () => {
		const job = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const finalText = "Autonomous chunk during rejected prompt.";
		const harness = await createRealHarness(async (call, manager) => {
			if (call === 1) {
				registerGatedJob(manager, "StreamingWake", job.promise, "WAKE");
				return { content: ["Started streaming wake."] };
			}
			await releaseWake.promise;
			return { content: [finalText] };
		});
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await submitRealPrompt(harness, created.sessionId, "start streaming wake");
			harness.session.setClientBridge({ deferAgentInitiatedTurns: false } as ClientBridge);
			job.resolve();
			const settle = harness.session.settleAsyncWork();
			await harness.waitForCall(2);

			const subscribed = Promise.withResolvers<void>();
			const subscribe = harness.session.subscribe.bind(harness.session);
			const subscribeSpy = vi.spyOn(harness.session, "subscribe").mockImplementation(listener => {
				subscribed.resolve();
				return subscribe(listener);
			});
			const second = harness.acp
				.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "must reject" }] })
				.then(
					value => ({ kind: "resolved" as const, value }),
					error => ({ kind: "rejected" as const, error }),
				);
			const admission = await Promise.race([
				subscribed.promise.then(() => "subscribed" as const),
				second.then(() => "settled" as const),
			]);
			releaseWake.resolve();
			const result = await second;
			await settle;
			await harness.terminalBoundary;
			subscribeSpy.mockRestore();

			expect(admission).toBe("settled");
			expect(result.kind).toBe("rejected");
			if (result.kind === "rejected") expect(result.error).toMatchObject({ code: -32003 });
			expect(assistantChunks(harness, finalText).every(update => autonomousMeta(update)?.state === "running")).toBe(
				true,
			);
		} finally {
			releaseWake.resolve();
			job.resolve();
			await harness.dispose();
		}
	});

	it("cancels the waiting id before a new prompt creates a fresh id", async () => {
		const job1 = Promise.withResolvers<void>();
		const job2 = Promise.withResolvers<void>();
		const secondText = "Second prompt started fresh background work.";
		const harness = await createRealHarness((call, manager) => {
			if (call === 1) {
				registerGatedJob(manager, "OldWait", job1.promise, "OLD");
				return { content: ["Old prompt is waiting."] };
			}
			registerGatedJob(manager, "FreshWait", job2.promise, "FRESH");
			return { content: [secondText] };
		});
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await submitRealPrompt(harness, created.sessionId, "old prompt");
			const firstRunning = autonomousUpdates(harness).find(update => update.meta.state === "running")!;
			const baseline = harness.wire.length;
			await submitRealPrompt(harness, created.sessionId, "new prompt");

			const after = autonomousUpdates(harness).filter(update => update.index >= baseline);
			const cancelled = after.find(
				update => update.meta.id === firstRunning.meta.id && update.meta.state === "cancelled",
			);
			const fresh = after.find(update => update.meta.id !== firstRunning.meta.id && update.meta.state === "running");
			const secondTextIndex = harness.wire.findIndex(
				entry =>
					entry.kind === "update" &&
					entry.notification.update.sessionUpdate === "agent_message_chunk" &&
					entry.notification.update.content.type === "text" &&
					entry.notification.update.content.text === secondText,
			);
			expect(cancelled).toBeDefined();
			expect(fresh).toBeDefined();
			expect(cancelled!.index).toBeLessThan(secondTextIndex);
			expect(fresh!.index).toBeLessThan(
				harness.wire.findIndex(entry => entry.kind === "prompt_response" && entry.label === "new prompt"),
			);
		} finally {
			job1.resolve();
			job2.resolve();
			await harness.dispose();
		}
	});

	it("cancels a waiting autonomous turn through session/cancel", async () => {
		const job = Promise.withResolvers<void>();
		const harness = await createRealHarness((call, manager) => {
			if (call === 1) {
				registerGatedJob(manager, "CancelledWait", job.promise, "CANCELLED");
				return { content: ["Waiting for cancellation."] };
			}
			return { content: ["Must not wake."] };
		});
		try {
			const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
			await submitRealPrompt(harness, created.sessionId, "cancel waiting turn");
			const suppress = vi.spyOn(harness.session, "suppressAutoResumeUntilPrompt");
			await harness.acp.cancel({ sessionId: created.sessionId });

			const terminal = autonomousUpdates(harness).find(update => update.meta.state === "cancelled");
			expect(suppress).toHaveBeenCalledTimes(1);
			expect(terminal).toBeDefined();
		} finally {
			job.resolve();
			await harness.dispose();
		}
	});

	it.each(["closeSession", "dispose"] as const)(
		"emits cancelled before %s tears down an autonomous turn",
		async action => {
			const job = Promise.withResolvers<void>();
			const harness = await createRealHarness((call, manager) => {
				if (call === 1) {
					registerGatedJob(manager, `Close-${action}`, job.promise, "CLOSED");
					return { content: ["Waiting for session close."] };
				}
				return { content: ["Must not survive close."] };
			});
			try {
				const created = await harness.acp.newSession({ cwd: harness.cwd, mcpServers: [] });
				await submitRealPrompt(harness, created.sessionId, `prepare ${action}`);
				if (action === "closeSession") await harness.acp.closeSession({ sessionId: created.sessionId });
				else await harness.acp.dispose();

				expect(autonomousUpdates(harness).filter(update => update.meta.state === "cancelled")).toHaveLength(1);
			} finally {
				job.resolve();
				await harness.dispose();
			}
		},
	);
});
