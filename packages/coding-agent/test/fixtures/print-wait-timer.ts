import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import { createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const root = TempDir.createSync("@print-timer-process-");
const auth = createInMemoryAuthStorage();
auth.keys.setRuntime("mock", "test-key");
const model = createMockModel({
	responses: [
		{ content: [{ type: "toolCall", name: "wait", arguments: { delayMs: 100 } }] },
		{ content: ["PAUSED"] },
		{ content: ["WOKE_BEFORE_EXIT"] },
	],
});
const { session } = await createAgentSession({
	cwd: root.path(),
	agentDir: root.path(),
	model,
	modelRegistry: new ModelRegistry(auth),
	sessionManager: SessionManager.inMemory(root.path()),
	settings: Settings.isolated({
		"async.printWake": true,
		"compaction.enabled": false,
		"retry.enabled": false,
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
	extensions: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
	bindProcessState: false,
	toolNames: ["wait"],
});
session.agent.streamFn = model.stream;
try {
	process.exitCode = await runPrintMode(session, { mode: "text", messages: ["wait and resume"] });
} finally {
	await session.dispose();
	auth.close();
	root.removeSync();
}
