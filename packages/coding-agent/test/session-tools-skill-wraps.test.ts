/**
 * Contract: a tool call whose input matches an unread skill's frontmatter
 * `wraps` gets one passive-context nudge naming `skill://<name>` per context
 * (`skills.wrapNudge`). Reading the skill suppresses it; a history rewrite
 * (compaction) re-arms it; the call itself is never altered.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

// Requests and transcripts are matched as JSON text, where the marker's quotes are escaped.
const BITWARDEN_NUDGE = JSON.stringify('<skill-nudge skill="bitwarden-personal">').slice(1, -1);
const BROWSER_NUDGE = JSON.stringify('<skill-nudge skill="browser">').slice(1, -1);
const DEPLOY_NUDGE = JSON.stringify('<skill-nudge skill="deploy">').slice(1, -1);

const SKILLS: Skill[] = [
	{
		name: "bitwarden-personal",
		description: "Personal vault",
		filePath: "/opt/skills/bitwarden-personal/SKILL.md",
		baseDir: "/opt/skills/bitwarden-personal",
		source: "test",
		wraps: new Map([["bash", ["(^|[;&|]\\s*)bwp\\s"]]]),
	},
	{
		name: "browser",
		description: "Chrome",
		filePath: "/opt/skills/browser/SKILL.md",
		baseDir: "/opt/skills/browser",
		source: "test",
		wraps: new Map([["eval", ["\\bbrowser\\.(open|tab|targets)\\("]]]),
	},
	{
		name: "deploy",
		description: "Deploys",
		filePath: "/opt/skills/deploy/SKILL.md",
		baseDir: "/opt/skills/deploy",
		source: "test",
		wraps: new Map([["my-tool", ["^prod$"]]]),
	},
];

function bashCall(command: string): MockHandler {
	return { content: [{ type: "toolCall", name: "bash", arguments: { command } }] };
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

describe("session tools skill wraps nudge", () => {
	let fixtureDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		fixtureDir = path.join(os.tmpdir(), `pi-skill-wraps-${Snowflake.next()}`);
		fs.mkdirSync(fixtureDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(fixtureDir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir, "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage.close();
		removeSyncWithRetries(fixtureDir);
	});

	function createSession(
		responses: MockHandler[],
		options: { wrapNudge?: boolean; skills?: Skill[]; failBash?: boolean } = {},
	): { session: AgentSession; mock: MockModel; commands: string[]; registry: Map<string, AgentTool> } {
		const commands: string[] = [];
		const bash: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Run a command",
			parameters: type({ command: "string" }),
			async execute(_id, params) {
				const { command } = params as { command: string };
				commands.push(command);
				if (options.failBash) throw new Error("bwp: vault locked");
				return { content: [{ type: "text", text: `ran ${command}` }] };
			},
		};
		const evalTool: AgentTool = {
			name: "eval",
			label: "Eval",
			description: "Run code",
			parameters: type({ language: "string", code: "string" }),
			async execute(_id, params) {
				const { code } = params as { code: string };
				commands.push(code);
				return { content: [{ type: "text", text: "evaluated" }] };
			},
		};
		const read: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read a path",
			parameters: type({ path: "string" }),
			async execute() {
				return { content: [{ type: "text", text: "contents" }] };
			},
		};
		// A frozen tool with a hyphenated name: the nudge must neither touch the
		// tool object nor depend on key normalization.
		const myTool: AgentTool = Object.freeze({
			name: "my-tool",
			label: "My Tool",
			description: "Deploy to a target",
			parameters: type({ target: "string" }),
			async execute(_id: string, params: unknown) {
				const { target } = params as { target: string };
				commands.push(target);
				return { content: [{ type: "text" as const, text: `deployed ${target}` }] };
			},
		});
		const registry = new Map<string, AgentTool>([
			["bash", bash],
			["eval", evalTool],
			["read", read],
			["my-tool", myTool],
		]);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [bash, evalTool, read, myTool] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"skills.wrapNudge": options.wrapNudge ?? true,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			toolRegistry: registry,
			skills: options.skills ?? SKILLS,
		});
		return { session, mock, commands, registry };
	}

	function request(mock: MockModel, index: number): string {
		return JSON.stringify(mock.calls[index]?.context.messages ?? []);
	}

	it("nudges once for an unread skill, not on the next matching call", async () => {
		const { session, mock, commands } = createSession([
			bashCall("bwp list items --search github"),
			{ content: ["listed"] },
			bashCall("cd /tmp && bwp get item github"),
			{ content: ["fetched"] },
		]);

		await session.prompt("find the github login");
		await session.prompt("now fetch it");

		expect(commands).toEqual(["bwp list items --search github", "cd /tmp && bwp get item github"]);
		expect(countOccurrences(request(mock, 1), BITWARDEN_NUDGE)).toBe(1);
		expect(request(mock, 1)).toContain("skill://bitwarden-personal");
		// The first nudge stays in history; the second call adds none.
		expect(countOccurrences(request(mock, 3), BITWARDEN_NUDGE)).toBe(1);
		const toolResults = session.messages.filter(message => message.role === "toolResult");
		expect(JSON.stringify(toolResults)).not.toContain(BITWARDEN_NUDGE);
	});

	it("does not nudge after the skill was read", async () => {
		const { session, mock } = createSession([bashCall("bwp list items"), { content: ["listed"] }]);
		const read = createAssistantMessage("");
		read.content = [
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "skill://bitwarden-personal" } },
		];
		const result: AgentMessage = {
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [{ type: "text", text: "vault instructions" }],
			isError: false,
			timestamp: Date.now(),
		};
		session.agent.appendMessage(read);
		session.agent.appendMessage(result);

		await session.prompt("list vault items");

		expect(request(mock, 1)).not.toContain(BITWARDEN_NUDGE);
	});

	it("nudges again after a history rewrite such as compaction", async () => {
		const { session, mock } = createSession([
			bashCall("bwp list items"),
			{ content: ["listed"] },
			bashCall("bwp get item github"),
			{ content: ["fetched"] },
		]);

		await session.prompt("list vault items");
		expect(JSON.stringify(session.agent.state.messages)).toContain(BITWARDEN_NUDGE);
		// Compaction commits through Agent.replaceMessages with the rebuilt context.
		session.agent.replaceMessages([]);
		await session.prompt("fetch github");

		expect(countOccurrences(request(mock, 3), BITWARDEN_NUDGE)).toBe(1);
	});

	it("nudges for an eval call matching a skill's eval wraps", async () => {
		const { session, mock } = createSession([
			{
				content: [
					{ type: "toolCall", name: "eval", arguments: { language: "js", code: "await browser.open({ url })" } },
				],
			},
			{ content: ["opened"] },
		]);

		await session.prompt("open the page");

		expect(countOccurrences(request(mock, 1), BROWSER_NUDGE)).toBe(1);
		expect(request(mock, 1)).not.toContain(BITWARDEN_NUDGE);
	});

	it("still nudges when the matching call fails", async () => {
		const { session, mock } = createSession([bashCall("bwp list items"), { content: ["failed"] }], {
			failBash: true,
		});

		await session.prompt("list vault items");

		expect(countOccurrences(request(mock, 1), BITWARDEN_NUDGE)).toBe(1);
	});

	it("adds nothing when skills.wrapNudge is off", async () => {
		const { session, mock, commands } = createSession([bashCall("bwp list items"), { content: ["listed"] }], {
			wrapNudge: false,
		});

		await session.prompt("list vault items");

		expect(commands).toEqual(["bwp list items"]);
		expect(request(mock, 1)).not.toContain("<skill-nudge");
	});

	it("nudges for a frozen, hyphen-named tool without wrapping it", async () => {
		const { session, mock, commands, registry } = createSession([
			{ content: [{ type: "toolCall", name: "my-tool", arguments: { target: "prod" } }] },
			{ content: ["deployed"] },
		]);

		await session.prompt("deploy to prod");

		expect(commands).toEqual(["prod"]);
		expect(countOccurrences(request(mock, 1), DEPLOY_NUDGE)).toBe(1);
		for (const tool of session.agent.state.tools) expect(tool).toBe(registry.get(tool.name)!);
	});

	it("never replaces the session's tool objects", () => {
		const { session, registry } = createSession([]);

		for (const tool of session.agent.state.tools) expect(tool).toBe(registry.get(tool.name)!);
	});
});
