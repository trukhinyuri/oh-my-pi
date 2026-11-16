import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

function firstUserText(messages: readonly { role: string; content: unknown }[]): string {
	const first = messages.find(message => message.role === "user");
	if (!first) return "";
	if (typeof first.content === "string") return first.content;
	return Array.isArray(first.content)
		? first.content
				.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
				.join("")
		: "";
}

async function firstTurn(omitDateCwdReminder: boolean | undefined): Promise<string> {
	using dir = TempDir.createSync("@sdk-reminder-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ provider: "mock", handler: { content: ["ok"] } });
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		authStorage: auth,
		modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
		settings: Settings.isolated({ "compaction.enabled": false }),
		sessionManager: SessionManager.inMemory(dir.path()),
		model,
		systemPrompt: ["sys"],
		toolNames: [],
		restrictToolNames: true,
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		bindProcessState: false,
		omitDateCwdReminder,
	});
	try {
		await session.prompt("hello");
		return firstUserText(model.calls[0].context.messages);
	} finally {
		await session.dispose();
		auth.close();
	}
}

describe("createAgentSession omitDateCwdReminder", () => {
	beforeAll(() => registerMockApi("sdk-reminder-test"));
	afterAll(() => unregisterCustomApis("sdk-reminder-test"));

	it("sends the date/cwd reminder by default", async () => {
		expect(await firstTurn(undefined)).toContain("<system-reminder>");
	});

	it("sends no system-reminder in the first user turn when omitted", async () => {
		expect(await firstTurn(true)).toBe("hello");
	});
});
