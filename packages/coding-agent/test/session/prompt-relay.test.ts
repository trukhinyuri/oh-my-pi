/**
 * Prompts of sessions without a UI (background requests, subagents) are shown in the UI of the
 * session they work for: approvals a rule asks for in every approval mode, and `ask` questions.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionApprovalPrompt,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry, agentDisplayState, NEEDS_INPUT_STATE } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	PromptRelayBroker,
	PromptRelayClosedError,
	promptRelayHeading,
} from "@oh-my-pi/pi-coding-agent/session/prompt-relay";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

/** A command the pattern below asks about in every approval mode; it only prints. */
const ASKED_COMMAND = "echo 'ran after the pkill omp rule was approved'";

const CHILD_SETTINGS = {
	"async.enabled": false,
	"bash.autoBackground.enabled": false,
	"bashInterceptor.enabled": false,
	"tools.approvalMode": "yolo",
	"bash.patterns": [{ match: "*pkill*omp*", approval: "prompt" }],
} as const;

interface ShownPrompt {
	text: string;
	answer: (value: "once" | "deny") => void;
}

/** A UI that records every approval prompt and form it is shown and answers when the test says so. */
function recordingUi(): { ui: ExtensionUIContext; approvals: ShownPrompt[]; forms: string[] } {
	const approvals: ShownPrompt[] = [];
	const forms: string[] = [];
	const ui = {
		approve: (prompt: ExtensionApprovalPrompt, options?: { signal?: AbortSignal }) => {
			const { promise, resolve, reject } = Promise.withResolvers<"once" | "deny">();
			options?.signal?.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")), {
				once: true,
			});
			approvals.push({ text: prompt.full, answer: resolve });
			return promise;
		},
		select: async () => undefined,
		formDialog: async (html: string) => {
			forms.push(html);
			return { data: { colour: "green" } };
		},
		notify: () => {},
	};
	return { ui: ui as unknown as ExtensionUIContext, approvals, forms };
}

async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}

function textOf(result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string {
	return (result.content ?? []).map(block => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

describe("prompts of headless sessions relayed to the session they work for", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	const parentId = `RelayParent-${Snowflake.next()}`;
	const childIds = [`RelayChildA-${Snowflake.next()}`, `RelayChildB-${Snowflake.next()}`] as const;
	const children: AgentSession[] = [];
	const unregister: Array<() => void> = [];

	async function createChild(agentId: string): Promise<AgentSession> {
		const cwd = path.join(tempDir, agentId);
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			cwd,
			agentDir: tempDir,
			authStorage,
			sessionManager: SessionManager.create(cwd, path.join(tempDir, "sessions", agentId)),
			settings: Settings.isolated(CHILD_SETTINGS),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["bash", "ask"],
			// As the fork controller and the task executor create their sessions.
			hasUI: false,
			advertiseHeadlessAsk: true,
			agentId,
			agentDisplayName: agentId.startsWith("RelayChildA") ? "fix the build" : "update the docs",
			parentAgentId: parentId,
			parentTaskPrefix: agentId,
		});
		return session;
	}

	function bashOf(session: AgentSession) {
		const bash = session.getToolByName("bash");
		if (!bash) throw new Error("Expected bash tool");
		return bash;
	}

	beforeAll(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-prompt-relay-${Snowflake.next()}-`));
		authStorage = await AuthStorage.create(":memory:");
		for (const id of childIds) children.push(await createChild(id));
	});

	afterEach(() => {
		for (const stop of unregister.splice(0)) stop();
	});

	afterAll(async () => {
		for (const child of children) await child.dispose();
		authStorage.close();
		AgentStorage.close();
		closeModelCache();
		removeSyncWithRetries(tempDir);
	});

	it("shows a child's approval in the parent's UI, named by the child, and runs the call once approved", async () => {
		const parent = recordingUi();
		unregister.push(PromptRelayBroker.global().registerHost(parentId, () => parent.ui));

		const call = bashOf(children[0]).execute("relay-approve", { command: ASKED_COMMAND });
		await until(() => parent.approvals.length === 1, "the approval in the parent's UI");

		const shown = parent.approvals[0].text;
		expect(shown.split("\n")[0]).toBe(promptRelayHeading(`fix the build (${childIds[0]})`));
		expect(shown).toContain("Prompt required by bash pattern: *pkill*omp*");
		// While it waits for the answer the agent is shown as needing input; its turn is still running.
		const waiting = AgentRegistry.global().get(childIds[0]);
		expect(waiting?.needsInput?.kind).toBe("approval");
		expect(waiting && agentDisplayState(waiting)).toBe(NEEDS_INPUT_STATE);

		parent.approvals[0].answer("once");
		expect(textOf(await call)).toContain("ran after the pkill omp rule was approved");
		expect(AgentRegistry.global().get(childIds[0])?.needsInput).toBeUndefined();
	});

	it("refuses the child's call when the parent's UI denies it", async () => {
		const parent = recordingUi();
		unregister.push(PromptRelayBroker.global().registerHost(parentId, () => parent.ui));

		const call = bashOf(children[0]).execute("relay-deny", { command: ASKED_COMMAND });
		await until(() => parent.approvals.length === 1, "the approval in the parent's UI");
		parent.approvals[0].answer("deny");

		await expect(call).rejects.toThrow("Tool call denied by user: bash");
	});

	it("queues two children's approvals in arrival order and gives each answer to the child that asked", async () => {
		const parent = recordingUi();
		unregister.push(PromptRelayBroker.global().registerHost(parentId, () => parent.ui));

		const first = bashOf(children[0]).execute("relay-first", { command: ASKED_COMMAND });
		await until(() => parent.approvals.length === 1, "the first child's approval");
		const second = bashOf(children[1]).execute("relay-second", { command: ASKED_COMMAND });
		await until(() => AgentRegistry.global().get(childIds[1])?.needsInput !== undefined, "the second child to wait");
		// One prompt at a time: the second child's is not shown while the first is open.
		expect(parent.approvals).toHaveLength(1);
		expect(parent.approvals[0].text).toContain(childIds[0]);

		// Deny the first, approve the second: each child gets its own answer.
		parent.approvals[0].answer("deny");
		await expect(first).rejects.toThrow("Tool call denied by user: bash");
		await until(() => parent.approvals.length === 2, "the second child's approval");
		expect(parent.approvals[1].text.split("\n")[0]).toBe(promptRelayHeading(`update the docs (${childIds[1]})`));
		parent.approvals[1].answer("once");
		expect(textOf(await second)).toContain("ran after the pkill omp rule was approved");
	});

	it("keeps the headless refusal, naming the rule, when no session it works for has a UI", async () => {
		// The parent exists but has no UI (print mode, a headless host).
		unregister.push(PromptRelayBroker.global().registerHost(parentId, () => undefined));

		const refusal = await bashOf(children[0])
			.execute("relay-no-ui", { command: ASKED_COMMAND })
			.then(
				() => "",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);

		expect(refusal).toContain("requires approval but no interactive UI available");
		expect(refusal).toContain("Prompt required by bash pattern: *pkill*omp*");
	});

	it("denies a pending approval with the reason when the parent session ends", async () => {
		const parent = recordingUi();
		const endParent = PromptRelayBroker.global().registerHost(parentId, () => parent.ui);

		const shown = bashOf(children[0]).execute("relay-parent-ends-shown", { command: ASKED_COMMAND });
		await until(() => parent.approvals.length === 1, "the approval in the parent's UI");
		const queued = bashOf(children[1]).execute("relay-parent-ends-queued", { command: ASKED_COMMAND });
		await until(() => AgentRegistry.global().get(childIds[1])?.needsInput !== undefined, "the second child to wait");
		endParent();

		for (const call of [shown, queued]) {
			const refusal = await call.then(
				() => "",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(refusal).toContain("Tool call denied: bash.");
			expect(refusal).toContain("The main session ended before it answered the prompt from");
		}
		expect(AgentRegistry.global().get(childIds[0])?.needsInput).toBeUndefined();
		expect(AgentRegistry.global().get(childIds[1])?.needsInput).toBeUndefined();
	});

	it("shows a child's ask form in the parent's UI and returns the answer to the child", async () => {
		const parent = recordingUi();
		unregister.push(PromptRelayBroker.global().registerHost(parentId, () => parent.ui));
		const ask = children[1].getToolByName("ask");
		if (!ask) throw new Error("Expected ask tool");

		const result = await ask.execute("relay-ask", {
			html: '<form><label>Which colour?<select name="colour"><option>green</option><option>red</option></select></label></form>',
		});

		expect(parent.forms).toHaveLength(1);
		expect(parent.forms[0]).toContain(promptRelayHeading(`update the docs (${childIds[1]})`));
		expect(textOf(result)).toContain("green");
	});

	it("resolves the nearest ancestor with a UI through the registry, and none when no ancestor has one", () => {
		const broker = new PromptRelayBroker();
		const registry = new AgentRegistry();
		const ui = recordingUi().ui;
		registry.register({ id: "Mid", displayName: "middle", kind: "sub", parentId: "Top", session: null });
		registry.register({ id: "Leaf", displayName: "leaf", kind: "sub", parentId: "Mid", session: null });
		// The direct parent is a subagent without a UI; its own parent has one.
		const stopMid = broker.registerHost("Mid", () => undefined);
		expect(broker.relayFor("Leaf", "Mid", registry)).toBeUndefined();
		const stopTop = broker.registerHost("Top", () => ui);
		expect(broker.relayFor("Leaf", "Mid", registry)?.hostId).toBe("Top");
		stopTop();
		expect(broker.relayFor("Leaf", "Mid", registry)).toBeUndefined();
		stopMid();
	});

	it("rejects with the closed error a prompt whose host ended while it was shown", async () => {
		const broker = new PromptRelayBroker();
		const registry = new AgentRegistry();
		registry.register({ id: "Solo", displayName: "solo", kind: "sub", parentId: "Host", session: null });
		const end = broker.registerHost("Host", () => recordingUi().ui);
		const relay = broker.relayFor("Solo", "Host", registry);
		if (!relay) throw new Error("Expected a relay");

		const pending = relay.request({ kind: "question", summary: "anything" }, (_ui, signal) => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")), { once: true });
			return promise;
		});
		end();

		await expect(pending).rejects.toBeInstanceOf(PromptRelayClosedError);
		expect(registry.get("Solo")?.needsInput).toBeUndefined();
	});
});
