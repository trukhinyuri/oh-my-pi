/**
 * Contract: a user prompt or steer whose text matches an unread skill's
 * frontmatter `triggers` carries a hidden hint (`skills.triggers: hint`) or the
 * skill body (`attach`) into the same model request; `off` adds nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SKILL_TRIGGER_HINT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/skill-activation";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const RESEARCH_BODY = "Investigate through primary sources.";

describe("AgentSession skill triggers", () => {
	let tempDir: string;
	let fixtureDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		fixtureDir = path.join(os.tmpdir(), `pi-skill-triggers-fixture-${Snowflake.next()}`);
		fs.mkdirSync(fixtureDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(fixtureDir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir, "models.yml"));
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-skill-triggers-${Snowflake.next()}`);
		fs.mkdirSync(path.join(tempDir, "research"), { recursive: true });
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		removeSyncWithRetries(tempDir);
	});

	afterAll(() => {
		authStorage.close();
		removeSyncWithRetries(fixtureDir);
	});

	async function createSession(
		responses: MockHandler[],
		mode: "off" | "hint" | "attach" = "hint",
	): Promise<{ session: AgentSession; mock: MockModel; skillPath: string }> {
		const skillPath = path.join(tempDir, "research", "SKILL.md");
		await Bun.write(
			skillPath,
			`---\nname: research\ndescription: Research\ntriggers: ['^\\s*investigate']\n---\n\n${RESEARCH_BODY}\n`,
		);
		const skill: Skill = {
			name: "research",
			description: "Research",
			filePath: skillPath,
			baseDir: path.dirname(skillPath),
			source: "test",
			triggers: ["^\\s*investigate"],
		};
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "skills.triggers": mode });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			skills: [skill],
		});
		return { session, mock, skillPath };
	}

	function customMessages(target: AgentSession, customType: string): CustomMessage[] {
		return target.messages.filter(
			(message): message is CustomMessage => message.role === "custom" && message.customType === customType,
		);
	}

	function requestText(mock: MockModel, index: number): string {
		return JSON.stringify(mock.calls[index]?.context.messages ?? []);
	}

	it("hints a triggered skill on a direct prompt", async () => {
		const { session, mock } = await createSession([{ content: ["ok"] }]);
		await session.prompt("Investigate the outage");

		const hints = customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE);
		expect(hints).toHaveLength(1);
		expect(hints[0].display).toBe(false);
		expect(hints[0].attribution).toBe("agent");
		expect(hints[0].details).toEqual({ skills: ["research"] });
		expect(requestText(mock, 0)).toContain("skill://research");
		expect(requestText(mock, 0)).not.toContain(RESEARCH_BODY);
	});

	it("hints a triggered skill on a steer dequeued at the boundary", async () => {
		const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await session.steer("investigate why the build broke");
		});

		await session.prompt("start the release");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(requestText(mock, 0)).not.toContain("skill://research");
		expect(requestText(mock, 1)).toContain("skill://research");
		const hints = customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE);
		expect(hints.map(hint => hint.details)).toEqual([{ skills: ["research"] }]);
	});

	it("does not hint a skill the context already read", async () => {
		const { session, mock } = await createSession([{ content: ["ok"] }]);
		const read = createAssistantMessage("");
		read.content = [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "skill://research" } }];
		const result: AgentMessage = {
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: RESEARCH_BODY }],
			isError: false,
			timestamp: Date.now(),
		};
		session.agent.appendMessage(read);
		session.agent.appendMessage(result);

		await session.prompt("investigate again");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it("does not hint a skill the message invokes explicitly", async () => {
		const { session } = await createSession([{ content: ["ok"] }]);
		const built = await session.buildUserSkillPrompt(session.skills[0], { args: "investigate the outage" });
		await session.promptCustomMessage({
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: built.message,
			display: true,
			details: built.details,
			attribution: "user",
		});

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toEqual([]);
	});

	it("attaches the skill body in attach mode", async () => {
		const { session, mock, skillPath } = await createSession([{ content: ["ok"] }], "attach");
		await session.prompt("investigate the outage");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toEqual([]);
		const attached = customMessages(session, SKILL_PROMPT_MESSAGE_TYPE);
		expect(attached).toHaveLength(1);
		expect(attached[0].display).toBe(false);
		expect(attached[0].attribution).toBe("agent");
		expect(attached[0].details).toEqual({ name: "research", path: skillPath });
		expect(requestText(mock, 0)).toContain(RESEARCH_BODY);
	});

	it("adds nothing when triggers are off", async () => {
		const { session, mock } = await createSession([{ content: ["ok"] }], "off");
		await session.prompt("investigate the outage");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toEqual([]);
		expect(customMessages(session, SKILL_PROMPT_MESSAGE_TYPE)).toEqual([]);
		expect(requestText(mock, 0)).not.toContain("skill://research");
	});

	it("does not hint text that does not match", async () => {
		const { session } = await createSession([{ content: ["ok"] }]);
		await session.prompt("please do not investigate");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toEqual([]);
	});

	it("hints a skill once per context and again after a history rewrite", async () => {
		const { session, mock } = await createSession([
			{ content: ["one"] },
			{ content: ["two"] },
			{ content: ["three"] },
			{ content: ["four"] },
		]);
		await session.prompt("investigate the outage");
		await session.prompt("investigate the logs");
		await session.prompt("investigate the metrics");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toHaveLength(1);
		expect(requestText(mock, 2).split("skill://research").length - 1).toBe(1);

		// Compaction commits through Agent.replaceMessages with the rebuilt context.
		session.agent.replaceMessages([]);
		await session.prompt("investigate once more");

		expect(customMessages(session, SKILL_TRIGGER_HINT_MESSAGE_TYPE)).toHaveLength(1);
		expect(requestText(mock, 3)).toContain("skill://research");
	});
});
