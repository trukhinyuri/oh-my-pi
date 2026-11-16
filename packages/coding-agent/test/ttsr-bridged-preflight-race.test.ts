import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { OperatorGuardRuntime } from "@oh-my-pi/pi-coding-agent/operator-guard";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TtsrCoordinator } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Type } from "@sinclair/typebox";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage: AuthStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("mock", "test-key");
const modelRegistry = new ModelRegistry(authStorage);

afterAll(() => authStorage.close());
afterEach(() => vi.restoreAllMocks());

const RULE: Rule = {
	name: "no-forbidden-token",
	path: "no-forbidden-token.md",
	content: "Do not write FORBIDDEN_TOKEN.",
	description: "bridged preflight race rule",
	condition: ["FORBIDDEN_TOKEN"],
	interruptMode: "always",
	repeatMode: "once",
	_source: { provider: "test", providerName: "test", path: "no-forbidden-token.md", level: "project" },
};

const ARGS = { path: "probe.txt", content: "FORBIDDEN_TOKEN\n" };

function writeTool(): AgentTool {
	return {
		name: "write",
		label: "write",
		description: "write a file",
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	} as unknown as AgentTool;
}

function makeSession(dir: string) {
	const manager = SessionManager.inMemory(dir);
	const settings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
	const runner = new ExtensionRunner([], new ExtensionRuntime(), dir, manager, modelRegistry, undefined, settings);
	const mock = createMockModel({ responses: [{ content: ["Done"] }] });
	const tool = writeTool();
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool] },
		streamFn: mock.stream,
		convertToLlm,
	});
	const ttsrManager = new TtsrManager({
		enabled: true,
		contextMode: "keep",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	expect(ttsrManager.addRule(RULE)).toBe(true);
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry,
		extensionRunner: runner,
		toolRegistry: new Map([[tool.name, tool]]),
		ttsrManager,
		autoApprove: true,
	});
	const preflight = (id: string) => runner.runToolCallPreflightBefore(id, tool, ARGS);
	const injected = () =>
		manager
			.getEntries()
			.filter(entry => entry.type === "ttsr_injection")
			.flatMap(entry => entry.injectedRules);
	return { session, preflight, injected, ttsrManager };
}

describe("TTSR on bridged tool calls with the operator guard", () => {
	it("refuses a staggered overlapping call with the same forbidden arguments while the first refusal is undelivered", async () => {
		using dir = TempDir.createSync("@pi-ttsr-bridged-race-");
		const { session, preflight, injected } = makeSession(dir.path());
		// The guard takes real time (I/O, a user prompt) for the first call only.
		let first = true;
		vi.spyOn(OperatorGuardRuntime.prototype, "beforeToolCall").mockImplementation(async () => {
			if (first) {
				first = false;
				await Bun.sleep(20);
			}
			return undefined;
		});
		const a = preflight("call-a");
		// B starts on a later tick, after A's TTSR match has claimed the once-rule, while A is still in its guard.
		await Bun.sleep(5);
		const b = await preflight("call-b");
		expect((await a)?.block).toBe(true);
		// Before the fix A had already marked the rule injected, so B's forbidden write went through unchecked.
		expect(b?.block).toBe(true);
		expect(b?.reason).toContain(RULE.content);
		// A third call after both, still in the same turn: the model has not seen any refusal yet.
		expect((await preflight("call-c"))?.block).toBe(true);
		expect(injected()).toEqual([]);
		// Once the turn ends the refusals have reached the model: `repeatMode: once` is spent, recorded once.
		await session.prompt("continue");
		await session.waitForIdle();
		expect(injected()).toEqual([RULE.name]);
		expect(await preflight("call-d")).toBeUndefined();
		await session.dispose();
	});

	it("does not crash when the TTSR check rejects while the guard is still awaiting", async () => {
		using dir = TempDir.createSync("@pi-ttsr-bridged-reject-");
		const { session, preflight } = makeSession(dir.path());
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			vi.spyOn(TtsrCoordinator.prototype, "beforeBridgedToolCall").mockImplementation(() =>
				Promise.reject(new Error("ast matcher failed")),
			);
			vi.spyOn(OperatorGuardRuntime.prototype, "beforeToolCall").mockImplementation(async () => {
				await Bun.sleep(20);
				return undefined;
			});
			await expect(preflight("call-reject")).rejects.toThrow("ast matcher failed");
			await Bun.sleep(5);
			// Before the fix the rejection had no handler during the guard's await: an unhandled rejection,
			// which the postmortem handler turns into a fatal exit.
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await session.dispose();
		}
	});

	it("keeps a once-rule available when the guard throws after TTSR claimed it", async () => {
		using dir = TempDir.createSync("@pi-ttsr-bridged-guard-throw-");
		const { session, preflight, injected, ttsrManager } = makeSession(dir.path());
		const guard = vi.spyOn(OperatorGuardRuntime.prototype, "beforeToolCall");
		guard.mockImplementationOnce(async () => {
			await Bun.sleep(5);
			throw new Error("guard unavailable");
		});
		await expect(preflight("call-throws")).rejects.toThrow("guard unavailable");
		// The refusal and its reminder were dropped with the throw: the rule must still fire next time.
		expect(injected()).toEqual([]);
		expect(ttsrManager.getInjectedRuleNames()).toEqual([]);
		guard.mockImplementation(async () => undefined);
		const retried = await preflight("call-retry");
		expect(retried?.block).toBe(true);
		expect(retried?.reason).toContain(RULE.content);
		await session.dispose();
	});
});
