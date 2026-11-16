// Title generation and the title-drift judge send conversation text to another
// model. That text passes the session's secret boundary like any provider
// request, and a title — stored, listed, replayed — never holds a secret value.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { builtinCredentialSecretEntries, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { buildTitleDriftJudgeInput } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Matches the built-in BearerToken pattern only after its `Bearer ` introducer. */
const BEARER = "abcdefghij0123456789xyzQRS";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;
const USAGE: ai.Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let session: AgentSession | undefined;
let authStorage: AuthStorage | undefined;
let previousNoTitle: string | undefined;

beforeEach(() => {
	previousNoTitle = Bun.env.PI_NO_TITLE;
	delete Bun.env.PI_NO_TITLE;
});

afterEach(async () => {
	if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
	else Bun.env.PI_NO_TITLE = previousNoTitle;
	vi.restoreAllMocks();
	await session?.dispose();
	authStorage?.close();
	session = undefined;
	authStorage = undefined;
});

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(builtinCredentialSecretEntries(), "k".repeat(64));
}

async function createSession(secrets: SecretObfuscator): Promise<AgentSession> {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const main = createMockModel({ handler: { content: ["ok"] } });
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: main.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"secrets.enabled": true,
			modelRoles: { tiny: `${model.provider}/${model.id}` },
		}),
		modelRegistry: new ModelRegistry(authStorage),
		sideStreamFn: main.stream,
		obfuscator: secrets,
		autoTitle: false,
	});
	return session;
}

function completion(text: string): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("title requests pass the secret boundary", () => {
	it("sends the title model placeholders, and stores a title without the value or a token", async () => {
		const secrets = obfuscator();
		const target = await createSession(secrets);
		// The conversation minted the token; the title context names it without its introducer.
		const minted = secrets.obfuscate(`Authorization: Bearer ${BEARER}`);
		const placeholder = PLACEHOLDER.exec(minted)?.[0];
		expect(placeholder).toBeDefined();
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			requests.push(JSON.stringify(context));
			// The title model echoes what it was shown.
			return completion(`Rotate token ${PLACEHOLDER.exec(JSON.stringify(context))?.[0] ?? "MISSING"}`);
		});

		const title = await target.generateTitle(`rotate the token ${BEARER} used by the deploy job`);

		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) {
			expect(request).not.toContain(BEARER);
			expect(request).toContain(placeholder!);
		}
		expect(title).toBe("Rotate token [redacted]");
	});

	it("leaves a title alone that only looks like it holds a placeholder", async () => {
		const target = await createSession(obfuscator());
		vi.spyOn(ai, "completeSimple").mockResolvedValue(completion("Replace $$VERSION$$ in templates"));

		expect(await target.generateTitle("replace the version token in the release templates")).toBe(
			"Replace $$VERSION$$ in templates",
		);
	});

	it("redacts what the drift judge reads, including display text restored into live state", () => {
		const secrets = obfuscator();
		const placeholder = PLACEHOLDER.exec(secrets.obfuscate(`Authorization: Bearer ${BEARER}`))?.[0];
		const messages = [
			{ role: "user", attribution: "user", content: [{ type: "text", text: "which token does the job use?" }] },
			// What a display rebuild leaves in live state: the value, without its introducer.
			{
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: `The job uses ${BEARER} for every request.` }],
			},
		] as unknown as AgentMessage[];

		const input = buildTitleDriftJudgeInput(`Check ${BEARER} usage`, messages, text => secrets.obfuscate(text));

		expect(JSON.stringify(input)).not.toContain(BEARER);
		expect(input.title).toBe(`Check ${placeholder} usage`);
		expect(input.recent).toEqual([
			{ role: "user", text: "which token does the job use?" },
			{ role: "assistant", text: `The job uses ${placeholder} for every request.` },
		]);
	});
});
