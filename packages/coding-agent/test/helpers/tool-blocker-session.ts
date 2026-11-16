import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import type { BlockerRecord } from "../../src/tools/blocker";

interface PersistedEntry {
	type?: string;
	message?: { role?: string; toolName?: string; details?: { blocker?: BlockerRecord } };
	customType?: string;
	details?: { blocker?: BlockerRecord; jobs?: Array<{ blocker?: BlockerRecord }> };
}

/** Run one isolated session and read its tool results and background deliveries from the closed JSONL file. */
export async function runBlockerTurn(options: {
	tools: AgentTool[];
	responses: readonly MockHandler[];
	todo?: TodoPhase[];
	background?: (jobs: AsyncJobManager, ownerId: string) => Promise<void>;
}): Promise<{
	blockers: Array<{ toolName?: string; blocker?: BlockerRecord }>;
	deliveries: NonNullable<PersistedEntry["details"]>[];
	contexts: string[];
	sent: string[];
}> {
	const dir = TempDir.createSync("@tool-blocker-replan-");
	const jobs = options.background ? new AsyncJobManager({}) : undefined;
	let session: AgentSession | undefined;
	try {
		const mock = createMockModel({ responses: options.responses, handler: () => ({ content: ["deferred"] }) });
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: options.tools },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.maxDelayMs": 300_000 }),
			modelRegistry: { getApiKey: () => "test-key" } as never,
			toolRegistry: new Map(options.tools.map(tool => [tool.name, tool])),
			...(jobs ? { agentId: "Owner", asyncJobManager: jobs } : {}),
		});
		if (options.todo) session.setTodoPhases(options.todo);
		if (options.background && jobs) {
			await options.background(jobs, "Owner");
			await session.settleAsyncWork();
		} else {
			await agent.prompt("finish the task");
		}
		await session.dispose();
		session = undefined;
		const entries = Bun.JSONL.parse(await Bun.file(manager.getSessionFile()!).text()) as PersistedEntry[];
		const blockers = entries
			.filter(entry => entry.type === "message" && entry.message?.role === "toolResult")
			.map(entry => ({ toolName: entry.message?.toolName, blocker: entry.message?.details?.blocker }));
		const deliveries = entries
			.filter(entry => entry.type === "custom_message" && entry.customType === "async-result")
			.map(entry => entry.details ?? {});
		const contexts = mock.model.calls.map(({ context }) => {
			const latest = context.messages.findLast(message => JSON.stringify(message).includes("<tool-blocker>"));
			return latest ? JSON.stringify(latest) : "";
		});
		return {
			blockers,
			deliveries,
			contexts,
			sent: mock.model.calls.map(({ context }) => JSON.stringify(context.messages)),
		};
	} finally {
		await session?.dispose();
		await jobs?.dispose();
		await dir.remove();
	}
}
