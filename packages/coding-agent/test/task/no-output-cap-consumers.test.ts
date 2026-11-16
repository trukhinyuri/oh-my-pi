import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const model = getBundledModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Expected bundled test model");
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
const sessions: AgentSession[] = [];

beforeEach(async () => {
	dir = TempDir.createSync("@pi-no-output-consumers-");
	setAgentDir(dir.path());
	auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("openai", "test-key");
	registry = new ModelRegistry(auth, dir.join("models.yml"));
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden in scripted consumer test"));
});
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	auth.close();
	vi.restoreAllMocks();
	__resetDirsFromEnvForTests();
	dir.removeSync();
});

function fixture(shape: string, recover = false) {
	let calls = 0;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: [], tools: [], messages: [] },
		streamFn: requested => {
			calls++;
			if (calls > 16) throw new Error("No-output recovery exceeded its bounded ladder");
			const visible = recover && calls > 4;
			const wall =
				shape === "auth"
					? "401 authentication failed"
					: shape === "quota"
						? "429 rate limit exceeded"
						: shape === "refusal"
							? "blocked by content filters"
							: shape === "raw-empty-with-text"
								? "Cloud Code Assist API returned a thought-only response without final output"
								: undefined;
			const message: AssistantMessage = {
				role: "assistant",
				api: requested.api,
				provider: requested.provider,
				model: requested.id,
				usage,
				timestamp: Date.now(),
				stopReason: !visible && (shape === "provider-empty" || wall) ? "error" : "stop",
				content: visible
					? [{ type: "text", text: "Recovered final answer" }]
					: shape === "raw-empty-with-text"
						? [{ type: "text", text: "Already delivered prefix" }]
						: shape === "signed"
							? [
									{ type: "thinking", thinking: "signed progress", thinkingSignature: "reasoning_content" },
									{ type: "text", text: "\n" },
								]
							: [],
				...(!visible && wall
					? { errorMessage: wall, errorId: AIError.classify(new Error(wall)) }
					: !visible && shape === "provider-empty"
						? {
								errorMessage: "Cloud Code Assist API returned a thought-only response without final output",
								errorId: AIError.create(AIError.Flag.EmptyResponse, AIError.Flag.Transient),
							}
						: {}),
			};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() =>
				stream.push(
					message.stopReason === "error"
						? { type: "error", reason: "error", error: message }
						: { type: "done", reason: "stop", message },
				),
			);
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "mechanical",
			"async.printWake": false,
		}),
		modelRegistry: registry,
	});
	sessions.push(session);
	return {
		session,
		get calls() {
			return calls;
		},
	};
}

async function taskOutcome(shape: string, structured: boolean, recover = false) {
	const run = fixture(shape, recover);
	vi.spyOn(sdk, "createAgentSession").mockResolvedValue({
		session: run.session,
		extensionsResult: {},
		setToolUIContext: () => {},
	} as never);
	const result = await runSubprocess({
		cwd: dir.path(),
		agent: { name: "no-output", description: "test", systemPrompt: "test", source: "bundled" },
		task: "Finish",
		index: 0,
		id: "no-output",
		modelOverride: [`${model.provider}/${model.id}`],
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: registry,
		enableLsp: false,
		structured,
		artifactsDir: dir.join("artifacts"),
		cleanupGraceMs: 100,
	});
	return { result, calls: run.calls };
}

describe("no-output cap consumer outcomes", () => {
	for (const shape of ["signed", "empty", "provider-empty"]) {
		it(`${shape}: print and unstructured tasks report failure`, async () => {
			const print = fixture(shape);
			expect(await runPrintMode(print.session, { mode: "text", initialMessage: "Finish" })).toBe(1);
			expect(print.calls).toBe(4);
			const task = await taskOutcome(shape, false);
			expect(task.calls).toBe(4);
			expect(task.result.exitCode).toBe(1);
			expect(task.result.error).toContain("retry cap");
		});
		it.each([true, false])(`${shape}: structured ladder remains bounded (recovers: %s)`, async recover => {
			const task = await taskOutcome(shape, true, recover);
			expect(task.calls).toBe(recover ? 7 : 16);
			expect(task.result.exitCode).toBe(recover ? 0 : 1);
			if (!recover) expect(task.result.error).toContain("retry cap");
		});
	}
	it.each(["auth", "quota", "refusal", "raw-empty-with-text"])(
		"does not remind through a real %s failure",
		async shape => {
			const task = await taskOutcome(shape, true, true);
			expect(task.calls).toBe(1);
			expect(task.result.exitCode).toBe(1);
		},
	);
});
