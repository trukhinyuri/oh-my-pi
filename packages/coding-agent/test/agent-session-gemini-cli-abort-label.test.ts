/**
 * Contract: a user interrupt (Esc, or the interrupt-and-send empty Enter) of a request on the
 * Google Gemini CLI / Antigravity provider path persists `USER_INTERRUPT_LABEL` on the aborted
 * assistant message, and the transcript label resolves to it — never the generic
 * "Operation aborted" stamped when the provider's transport text "Request was aborted" wins.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveAbortLabel, shouldRenderAbortReason } from "@oh-my-pi/pi-tui/chat/messages";
import { TempDir } from "@oh-my-pi/pi-utils";

const ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Antigravity)",
	api: "google-gemini-cli",
	provider: "google-antigravity",
	baseUrl: ENDPOINT,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

function sseResponse(body: ReadableStream<Uint8Array>): Response {
	const response = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	Object.defineProperty(response, "url", { value: `${ENDPOINT}/v1internal:streamGenerateContent?alt=sse` });
	return response;
}

describe("AgentSession user interrupt label on the Gemini CLI provider path", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	const authStorages: AuthStorage[] = [];
	// Pin the client version so the manifest lookup stays off the injected fetch.
	const savedAntigravityVersion = process.env.PI_AI_ANTIGRAVITY_VERSION;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-gemini-cli-abort-label-");
	});

	beforeEach(() => {
		process.env.PI_AI_ANTIGRAVITY_VERSION = "2.19.1";
		// Upstream 9a37046d3a pauses google-antigravity; this path is reached by a user who
		// turned it back on (`auth.unpausedProviders`, af8e4c142b).
		setUnpausedProviders(["google-antigravity"]);
	});

	afterEach(async () => {
		setUnpausedProviders([]);
		if (savedAntigravityVersion === undefined) delete process.env.PI_AI_ANTIGRAVITY_VERSION;
		else process.env.PI_AI_ANTIGRAVITY_VERSION = savedAntigravityVersion;
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	async function createSession(fetchImpl: FetchImpl): Promise<AgentSession> {
		const apiKey = JSON.stringify({ token: "token", projectId: "proj-123" });
		const agent = new Agent({
			getApiKey: () => apiKey,
			convertToLlm,
			initialState: { model: antigravityModel, systemPrompt: ["Test"], tools: [] },
			// The loop's abort signal reaches the real provider; only transport is stubbed.
			streamFn: (model, context, options) =>
				streamGoogleGeminiCli(model as Model<"google-gemini-cli">, context, {
					apiKey,
					signal: options?.signal,
					antigravityEndpointMode: "production",
					fetch: fetchImpl,
				}),
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("google-antigravity", apiKey);
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		return session;
	}

	function lastAssistant(session: AgentSession): AssistantMessage {
		const message = session.agent.state.messages.findLast(entry => entry.role === "assistant");
		if (message?.role !== "assistant") throw new Error("no assistant message recorded");
		return message;
	}

	function expectUserInterruptLabel(message: AssistantMessage): void {
		expect(message.stopReason).toBe("aborted");
		expect(message.errorMessage).toBe(USER_INTERRUPT_LABEL);
		expect(AIError.is(message.errorId, AIError.Flag.UserInterrupt)).toBe(true);
		expect(resolveAbortLabel(message)).toBe(USER_INTERRUPT_LABEL);
		expect(shouldRenderAbortReason(message)).toBe(false);
	}

	it("labels an interrupt before the first SSE event as a user interrupt", async () => {
		const requested = Promise.withResolvers<void>();
		const fetchImpl: FetchImpl = async (_input, init) => {
			requested.resolve();
			const signal = init?.signal;
			const { promise, reject } = Promise.withResolvers<Response>();
			if (signal?.aborted) reject(signal.reason);
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			return promise;
		};
		const live = await createSession(fetchImpl);
		const running = live.prompt("hi");
		await requested.promise;

		await live.abort({ reason: USER_INTERRUPT_LABEL });
		await running.catch(() => {});
		await live.waitForIdle();

		expectUserInterruptLabel(lastAssistant(live));
	});

	it("labels an interrupt after streamed output as a user interrupt", async () => {
		const streamed = Promise.withResolvers<void>();
		const fetchImpl: FetchImpl = async (_input, init) => {
			const signal = init?.signal;
			const chunk = `data: ${JSON.stringify({
				response: { candidates: [{ content: { parts: [{ text: "partial answer" }] } }] },
			})}\n\n`;
			let sent = false;
			const stall = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => stall.resolve(), { once: true });
			return sseResponse(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						if (!sent) {
							sent = true;
							controller.enqueue(new TextEncoder().encode(chunk));
							return;
						}
						await stall.promise;
						controller.error(signal?.reason ?? new DOMException("aborted", "AbortError"));
					},
					cancel() {
						stall.resolve();
					},
				}),
			);
		};
		const live = await createSession(fetchImpl);
		live.subscribe(event => {
			if (event.type !== "message_update" || event.message.role !== "assistant") return;
			if (event.message.content.some(block => block.type === "text" && block.text.includes("partial"))) {
				streamed.resolve();
			}
		});
		const running = live.prompt("hi");
		await streamed.promise;

		await live.abort({ reason: USER_INTERRUPT_LABEL });
		await running.catch(() => {});
		await live.waitForIdle();

		const message = lastAssistant(live);
		expectUserInterruptLabel(message);
		expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial answer" }));
	});
});
