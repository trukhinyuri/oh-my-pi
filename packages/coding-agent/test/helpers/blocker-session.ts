import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/** One user turn, real tool dispatch and provider-visible follow-up, without a network model. */
export async function runFaultSession(
	tool: AgentTool,
	attempts = 1,
): Promise<{
	toolResults: ToolResultMessage[];
	additionalContext: string[];
}> {
	const temp = TempDir.createSync("@blocker-session-");
	const responses: MockResponse[] = Array.from({ length: attempts }, (_, index) => ({
		content: [{ type: "toolCall", id: `fault-${index}`, name: tool.name, arguments: {} }],
	}));
	responses.push({ content: ["Turn complete."] });
	const model = createMockModel({ responses });
	const getApiKey = () => "test-key";
	const modelRegistry = { getApiKey } as never;
	const agent = new Agent({
		getApiKey,
		initialState: { model, systemPrompt: ["Test"], tools: [tool], messages: [] },
		convertToLlm,
		getToolContext: (call): AgentToolContext => ({
			sessionManager: session.sessionManager,
			modelRegistry,
			model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => agent.hasQueuedMessages(),
			abort: () => agent.abort(),
			settings: session.settings,
			toolCall: call,
			addAdditionalContext: call?.addAdditionalContext,
		}),
		streamFn: model.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(temp.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		toolRegistry: new Map([[tool.name, tool]]),
	});
	try {
		await session.prompt("Exercise the fixture tool.");
		// The next provider request, not just local agent state, is the consumer of additionalContext.
		const messages = model.calls.at(-1)?.context.messages ?? [];
		return {
			toolResults: messages.filter((message): message is ToolResultMessage => message.role === "toolResult"),
			additionalContext: messages
				.filter(message => message.role === "developer")
				.map(message =>
					typeof message.content === "string"
						? message.content
						: message.content
								.filter(block => block.type === "text")
								.map(block => block.text)
								.join("\n"),
				),
		};
	} finally {
		await session.dispose();
		await temp.remove();
	}
}
