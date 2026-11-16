/**
 * The provider prompt cache is keyed by the request's prefix: tool definitions, then the system
 * prompt. A session resumed by a new process must rebuild both byte for byte, or the first turn
 * after `omp --continue` pays for the whole prefix again.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

describe("the cacheable request prefix of a resumed session", () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-resume-prefix-${Snowflake.next()}-`));

	afterAll(() => {
		AgentStorage.close();
		closeModelCache();
		removeSyncWithRetries(tempDir);
	});

	it("is the same after the session is closed and opened again from its file", async () => {
		const cwd = path.join(tempDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(path.join(cwd, "notes.txt"), "a file the workspace tree lists\n");
		const sessionDir = path.join(tempDir, "sessions");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");

		/** One process's view: the session, one turn, and the prefix that turn was sent with. */
		async function turn(sessionManager: SessionManager, text: string) {
			const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
			const { session } = await createAgentSession({
				cwd,
				agentDir: tempDir,
				authStorage,
				sessionManager,
				settings: Settings.isolated({}),
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				hasUI: true,
			});
			// The request the agent builds, without a provider behind it.
			session.agent.streamFn = mock.stream;
			await session.prompt(text);
			const context = mock.calls.at(-1)?.context;
			if (!context) throw new Error("the turn sent no request");
			const prefix = {
				// What the provider is sent of each tool, in order.
				tools: JSON.stringify(
					(context.tools ?? []).map(tool => ({
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters,
					})),
				),
				system: JSON.stringify(context.systemPrompt),
			};
			const file = session.sessionManager.getSessionFile();
			await session.dispose();
			return { prefix, file };
		}

		const original = await turn(SessionManager.create(cwd, sessionDir), "hello");
		if (!original.file) throw new Error("the session has no file");
		// Long enough for a relative time in the prompt ("just now" -> "1s ago") to drift.
		await Bun.sleep(1_100);
		const resumed = await turn(await SessionManager.open(original.file, sessionDir), "again");
		authStorage.close();

		expect(original.prefix.tools.length).toBeGreaterThan(2);
		expect(resumed.prefix.tools).toBe(original.prefix.tools);
		expect(resumed.prefix.system).toBe(original.prefix.system);
	});
});
