import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Advisors produced 5,139 of 6,525 quota errors in the 2026-10/11 telemetry: an
// advisor whose model hit its usage limit kept re-asking that model (4,736
// Codex `usage_limit_reached` errors at ~1/s for edge-case-defect-recall).
// A usage-limit error must mark the model exhausted until its reported reset,
// move the advisor to the next model in its chain, and never spin.
const USAGE_LIMIT = "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
const HOUR_MS = 60 * 60_000;

describe("advisor usage-limit failover", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let primary: Model;
	let fallback: Model;
	let secondFallback: Model;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-advisor-usage-failover-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai-codex", "test-key");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("google", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const p = getBundledModel("openai-codex", "gpt-5.6-sol");
		const f = getBundledModel("anthropic", "claude-sonnet-4-5");
		const s = getBundledModel("google", "gemini-2.5-flash");
		if (!p || !f || !s) throw new Error("Expected bundled advisor models to exist");
		primary = p;
		fallback = f;
		secondFallback = s;
	});

	afterAll(() => {
		tempDir.removeSync();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		modelRegistry.clearSuppressedSelectors();
	});

	/**
	 * Start a session whose advisor runs on `primary` with `fallbackChains.advisor`.
	 * `exhausted` lists the model ids that answer with a usage-limit error;
	 * `resetInMs` is the reset the provider's usage report gives for them.
	 */
	async function startSession(scenario: { exhausted: Set<string>; resetInMs?: number; chain?: Model[] }) {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const main = createMockModel({ handler: { content: ["primary complete"] } });
		const advisorMock = createMockModel();
		const advisorRequests: string[] = [];
		const agent = new Agent({
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: main.stream,
		});
		const chain = scenario.chain ?? [fallback, secondFallback];
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": "1",
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 90_000,
			"retry.fallbackOn": "usage-limit",
			"retry.fallbackRevertPolicy": "cooldown-expiry",
			"retry.fallbackChains": { advisor: chain.map(model => `${model.provider}/${model.id}`) },
		});
		settings.setModelRole("advisor", `${primary.provider}/${primary.id}`);
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			advisorStreamFn: (model, context, options) => {
				advisorRequests.push(model.id);
				if (scenario.exhausted.has(model.id)) {
					advisorMock.push({ content: [], stopReason: "error", errorMessage: USAGE_LIMIT });
				} else {
					advisorMock.push({ content: ["advisor ok"] });
				}
				return advisorMock.stream(model, context, options);
			},
		});
		vi.spyOn(modelRegistry.authStorage.limits, "markReached").mockImplementation(async () => {
			const now = Date.now();
			if (scenario.resetInMs === undefined) return { switched: false };
			return {
				switched: false,
				blockedUntilMs: now + scenario.resetInMs,
				requestedBlockedUntilMs: now + 30 * 60_000,
				reportResetAtMs: now + scenario.resetInMs,
			};
		});
		const s = session;
		expect(s.setAdvisorEnabled(true)).toBe(true);
		const review = async (prompt: string) => {
			await s.prompt(prompt);
			await s.waitForIdle();
			await s.waitForAdvisorCatchup(5000, { waitThroughRecovery: true });
		};
		return { s, advisorRequests, review };
	}

	it("moves to the next chain model on the first usage-limit error", async () => {
		const { s, advisorRequests, review } = await startSession({
			exhausted: new Set([primary.id]),
			resetInMs: 2 * HOUR_MS,
		});
		await review("first turn hits the usage limit");

		expect(advisorRequests).toEqual([primary.id, fallback.id]);
		expect(s.getAdvisorAgent()?.state.model.id).toBe(fallback.id);
	});

	it("keeps the exhausted model out until its reported reset, then returns to it", async () => {
		const exhausted = new Set([primary.id]);
		const { s, advisorRequests, review } = await startSession({ exhausted, resetInMs: 2 * HOUR_MS });
		await review("first turn hits the usage limit");
		const start = Date.now();
		const clock = vi.spyOn(Date, "now");

		// Past the 30-minute heuristic cooldown, still before the reported reset.
		clock.mockReturnValue(start + 45 * 60_000);
		await review("turn before the reset");
		expect(advisorRequests.filter(id => id === primary.id)).toHaveLength(1);
		expect(s.getAdvisorAgent()?.state.model.id).toBe(fallback.id);

		// The provider serves the primary again once its reported reset passes.
		exhausted.clear();
		clock.mockReturnValue(start + 2 * HOUR_MS + 60_000);
		await review("turn after the reset");
		expect(advisorRequests.filter(id => id === primary.id)).toHaveLength(2);
		expect(advisorRequests.at(-1)).toBe(primary.id);
		expect(s.getAdvisorAgent()?.state.model.id).toBe(primary.id);
	});

	it("asks each exhausted model once, then pauses instead of retrying in a loop", async () => {
		const { s, advisorRequests, review } = await startSession({
			exhausted: new Set([primary.id, fallback.id, secondFallback.id]),
		});
		await review("first turn exhausts the chain");
		await review("second turn while paused");
		await review("third turn while paused");

		expect(advisorRequests).toEqual([primary.id, fallback.id, secondFallback.id]);
		expect(s.getAdvisorStatusOverview().advisors.map(advisor => advisor.status)).toEqual(["quota_exhausted"]);
	});

	it("resumes reviewing after the earliest reported reset once the whole chain was exhausted", async () => {
		const exhausted = new Set([primary.id, fallback.id, secondFallback.id]);
		const { s, advisorRequests, review } = await startSession({ exhausted, resetInMs: HOUR_MS });
		await review("first turn exhausts the chain");
		expect(advisorRequests).toEqual([primary.id, fallback.id, secondFallback.id]);
		const start = Date.now();
		const clock = vi.spyOn(Date, "now");

		clock.mockReturnValue(start + 30 * 60_000);
		await review("turn before the reset stays paused");
		expect(advisorRequests).toHaveLength(3);

		exhausted.clear();
		clock.mockReturnValue(start + HOUR_MS + 60_000);
		await review("turn after the reset");
		expect(advisorRequests).toHaveLength(4);
		expect(advisorRequests.at(-1)).toBe(primary.id);
		expect(s.getAdvisorAgent()?.state.model.id).toBe(primary.id);
	});
});
