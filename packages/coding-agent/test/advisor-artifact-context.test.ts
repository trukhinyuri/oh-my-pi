import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ArtifactProtocolHandler } from "../src/internal-urls/artifact-protocol";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { AgentSession } from "../src/session/agent-session";
import { ArtifactManager } from "../src/session/artifacts";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { wrapToolWithMetaNotice } from "../src/tools/output-meta";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

describe("advisor loop artifact context", () => {
	let temp: TempDir;
	let auth: AuthStorage;
	let session: AgentSession | undefined;
	beforeAll(() => {
		temp = TempDir.createSync("advisor-artifact-context-");
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
	});
	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});
	afterAll(async () => {
		auth.close();
		await temp.remove();
	});

	for (const contextMode of ["fresh", "shared", "frozen", "absent"] as const) {
		it(`preserves artifact recovery and context ownership: ${contextMode}`, async () => {
			const full = "unique complete output\n" + "Жé語\n".repeat(10000);
			const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["done"] }] });
			const advisor = createMockModel({
				provider: "anthropic",
				responses: [
					{ content: [{ type: "toolCall", name: "read", arguments: {} }] },
					{ content: ["reviewed"], stopReason: "stop" },
				],
			});
			let received: AgentToolContext | undefined;
			const tool: AgentTool = wrapToolWithMetaNotice({
				name: "read",
				label: "Read",
				description: "Fixture capture",
				parameters: type({}),
				execute: async (_id, _args, _signal, _update, context) => {
					received = context;
					return { content: [{ type: "text", text: full }], details: {} };
				},
			});
			const settings = Settings.isolated({
				"advisor.syncBacklog": "1",
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"tools.artifactSpillThreshold": 1,
				"tools.artifactTailBytes": 1,
				"tools.artifactHeadBytes": 0,
			});
			const owner = new ArtifactManager(
				temp.join(`artifacts-${contextMode}`),
				undefined,
				undefined,
				"fixture-parent",
			);
			const manager = SessionManager.inMemory(temp.path());
			manager.adoptArtifactManager(owner);
			const modelRegistry = new ModelRegistry(auth, temp.join("models.yml"));
			const borrowed: AgentToolContext = {
				sessionManager: manager,
				settings,
				modelRegistry,
				model: primary,
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => session?.agent.abort(),
				toolNames: ["read", "write", "bash"],
			};
			if (contextMode === "frozen") Object.freeze(borrowed);
			session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model: primary, systemPrompt: [], tools: [] },
					streamFn: primary.stream,
				}),
				sessionManager: manager,
				settings,
				modelRegistry,
				advisorTools: fixedAdvisorTools(tool),
				advisorStreamFn: advisor.stream,
				advisorGetToolContext:
					contextMode === "absent"
						? undefined
						: contextMode === "fresh"
							? toolCall => ({ ...borrowed, toolCall, addAdditionalContext: toolCall?.addAdditionalContext })
							: () => borrowed,
			});
			settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
			expect(session.setAdvisorEnabled(true)).toBe(true);
			await session.prompt("review without mutating files");
			expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
			const review = session.getAdvisorAgent();
			if (!review) throw new Error("advisor missing");
			const result = review.state.messages.find(
				message => message.role === "toolResult" && message.toolName === "read",
			);
			if (!result || result.role !== "toolResult") throw new Error("read result missing");
			const details = result.details as { meta?: { artifactError?: string; truncation?: { artifactId?: string } } };
			if (contextMode === "absent") {
				expect(details.meta?.artifactError).toBe("write");
				expect(details.meta?.truncation?.artifactId).toBeUndefined();
				expect(await owner.listFiles()).toEqual([]);
				return;
			}
			expect(received?.toolNames).toEqual(["advise", "read"]);
			expect(received?.settings).toBe(settings);
			expect(borrowed.toolNames).toEqual(["read", "write", "bash"]);
			expect(received).not.toBe(borrowed);
			if (contextMode === "fresh") {
				expect(received?.toolCall?.toolCalls.some(call => call.name === "read")).toBe(true);
			}
			const id = details.meta?.truncation?.artifactId;
			if (!id) throw new Error("artifact missing");
			expect(details.meta?.artifactError).toBeUndefined();
			expect(await owner.ownerOf(id)).toBe("fixture-parent");
			const recovered = await new ArtifactProtocolHandler().resolve(parseInternalUrl(`artifact://${id}`), {
				localProtocolOptions: { getArtifactsDir: () => owner.dir },
			});
			expect(Buffer.from(recovered.content)).toEqual(Buffer.from(full));
		});
	}
});
