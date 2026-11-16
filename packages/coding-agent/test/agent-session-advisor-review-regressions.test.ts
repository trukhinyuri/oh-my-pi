import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { AdvisorConfig } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { AdviseTool, AdvisorRuntime } from "../src/advisor";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";

let session: AgentSession | undefined;
let auth: AuthStorage | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	if (session) {
		session.agent.state.isStreaming = false;
		session.agent.clearSteeringQueue();
		await session.dispose();
	}
	auth?.close();
	session = undefined;
	auth = undefined;
});

function answer(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "anthropic",
		model: "test",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function fixture(
	options: {
		sync?: "off" | "strict" | "3";
		limit?: number;
		notes?: Array<"concern" | "nit" | "blocker">;
		configs?: AdvisorConfig[];
		failure?: boolean | "quota";
	} = {},
) {
	let advisors: SessionAdvisors | undefined;
	const enable = SessionAdvisors.prototype.setAdvisorEnabled;
	vi.spyOn(SessionAdvisors.prototype, "setAdvisorEnabled").mockImplementation(
		function (this: SessionAdvisors, enabled) {
			advisors = this;
			return enable.call(this, enabled);
		},
	);
	const notes = [...(options.notes ?? [])];
	let reviews = 0;
	const mock = createMockModel({
		provider: "anthropic",
		handler: context => {
			reviews++;
			if (options.failure && JSON.stringify(context.systemPrompt).includes("failing-reviewer")) {
				return { throw: options.failure === "quota" ? "insufficient_quota" : "model not found" };
			}
			const severity = notes.shift();
			return severity
				? {
						content: [
							{
								type: "toolCall",
								name: "advise",
								arguments: { note: `Missing audit row ${reviews}.`, severity },
							},
						],
					}
				: { content: ["Reviewed."] };
		},
	});
	auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"advisor.syncBacklog": options.sync ?? "strict",
		"advisor.rereviewLimit": options.limit ?? 0,
		"advisor.immuneTurns": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const primary = new Agent({
		initialState: { model: mock, messages: [], tools: [], systemPrompt: [] },
		streamFn: mock.stream,
	});
	session = new AgentSession({
		agent: primary,
		settings,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth),
		advisorTools: fixedAdvisorTools(),
		advisorStreamFn: mock.stream,
		advisorConfigs: options.configs ?? [{ name: "Final reviewer", reviewMode: "agent-end" }],
	});
	expect(session.setAdvisorEnabled(true)).toBe(true);
	if (!advisors) throw new Error("Missing advisor controller");
	const controller = advisors as SessionAdvisors;
	const events: AgentSessionEvent[] = [];
	session.subscribe(event => events.push(event));
	primary.state.isStreaming = true;
	primary.replaceMessages([{ role: "user", content: "Finish the change", timestamp: 1 }]);
	return {
		controller,
		session,
		primary,
		notes,
		events: () => events.filter(event => event.type === "advisor_review"),
		allEvents: () => events,
		reviewedTexts: () => mock.calls.map(call => JSON.stringify(call.context.messages)),
		clearEvents: () => {
			events.length = 0;
		},
		reviews: () => reviews,
		boundary: async (text: string) => {
			primary.state.messages.push(answer(text));
			await controller.onPrimaryTurnEnd(primary.state.messages, false);
		},
		continue: () => {
			primary.state.messages.push(...primary.peekSteeringQueue());
			primary.clearSteeringQueue();
			controller.onPrimaryTurnStart();
		},
	};
}

describe("advisor review rejection regressions", () => {
	it("F1: async-only continuation has no synchronous review status", async () => {
		const f = fixture({ sync: "off", notes: ["concern"] });
		await f.boundary("Original");
		await f.session.waitForAdvisorCatchup(2_000);
		expect(f.primary.hasQueuedMessages()).toBe(true);
		f.continue();
		await f.boundary("Revision");
		expect(f.events()).toEqual([]);
	});

	it("F1: missing original reviewers ends unreviewed without revision=true", async () => {
		const f = fixture({ limit: 1, notes: ["concern"] });
		await f.boundary("Original");
		f.continue();
		f.session.setAdvisorEnabled(false);
		f.clearEvents();
		await f.boundary("Revision");
		expect(f.events()).toEqual([{ type: "advisor_review", phase: "end", outcome: "revised_unchecked" }]);
	});

	it.each([0, 1])("F2: headless drain cannot exceed re-review limit %s", async limit => {
		const f = fixture({ limit, notes: ["concern", "concern"] });
		await f.boundary("Original");
		f.continue();
		await f.boundary("Revision");
		if (limit === 1) {
			f.continue();
			await f.boundary("Second revision");
		}
		const reviewed = f.reviews();
		f.session.prepareForHeadlessAdvisorDrain();
		await f.session.waitForAdvisorCatchup(2_000);
		expect(f.reviews()).toBe(reviewed);
	});

	it("F4: below-threshold backlog emits no wait status", async () => {
		const f = fixture({ sync: "3" });
		await f.boundary("Original");
		await f.session.waitForAdvisorCatchup(2_000);
		expect(f.events()).toEqual([]);
	});

	it("F4: an unchanged boundary cannot inherit a prior completed review", async () => {
		const f = fixture();
		await f.boundary("Original");
		expect(f.reviews()).toBe(1);
		f.clearEvents();
		await f.controller.onPrimaryTurnEnd(f.primary.state.messages, false);
		expect(f.reviews()).toBe(1);
		expect(f.events()).toEqual([]);
	});

	it.each([0, 1])("R1/F5: queued steer delays the terminal review until its final answer, limit=%s", async limit => {
		const f = fixture({ limit, notes: ["concern"] });
		await f.boundary("Original");
		f.continue();
		f.clearEvents();
		const advise = f.session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
		if (!advise) throw new Error("Missing advise tool");
		await advise.execute("late-blocker", {
			note: "The revision deletes the production audit table.",
			severity: "blocker",
		});
		const delivered = Promise.withResolvers<void>();
		setImmediate(delivered.resolve);
		await delivered.promise;
		expect(f.primary.hasQueuedMessages()).toBe(true);
		await f.boundary("First revision");
		expect(f.reviews()).toBe(1);
		expect(f.events()).toEqual([]);
		f.continue();
		await f.boundary("Second revision");
		if (limit === 0) {
			expect(f.reviews()).toBe(1);
			expect(f.events()).toEqual([{ type: "advisor_review", phase: "end", outcome: "revised_unchecked" }]);
		} else {
			expect(f.reviews()).toBe(2);
			expect(f.reviewedTexts()[1]).toContain("Second revision");
			expect(f.events()).toEqual([
				{ type: "advisor_review", phase: "start", revision: true },
				{ type: "advisor_review", phase: "end", outcome: "clean", revision: true },
			]);
		}
	});

	it("F5: in-conversation compaction preserves the spent re-review budget", async () => {
		const f = fixture({ limit: 1, notes: ["concern", "concern"] });
		await f.boundary("Original");
		f.continue();
		await f.boundary("First revision");
		f.continue();
		// Match the maintenance hook: replace history first, then re-prime advisors.
		f.primary.replaceMessages([answer("Compacted transcript tail without the old user message")]);
		f.controller.resetAllRuntimes("test-compaction", { compacted: true });
		await f.boundary("Second revision");
		expect(f.reviews()).toBe(2);
	});

	it("F5: runtime rebuild preserves the original reviewer subset by slug", async () => {
		const f = fixture({ limit: 1, notes: ["concern"] });
		await f.boundary("Original");
		f.continue();
		f.session.setAdvisorContextPrompt("Reloaded context");
		await f.boundary("First revision");
		expect(f.reviews()).toBe(2);
		expect(f.events().at(-1)).toEqual({ type: "advisor_review", phase: "end", outcome: "clean", revision: true });
	});

	it("F5: conversation reset clears re-review state even with a retained user object", async () => {
		const f = fixture({ limit: 1, notes: ["concern", "concern", "concern"] });
		await f.boundary("Original");
		f.continue();
		await f.boundary("First revision");
		f.continue();
		f.controller.resetSessionState({ preserveCost: true });
		await f.boundary("New conversation original");
		f.continue();
		await f.boundary("New conversation revision");
		expect(f.reviews()).toBe(4);
	});

	it("F6: actual continuation delivery wins over another reviewer's failure", async () => {
		const f = fixture({
			notes: ["concern"],
			failure: true,
			configs: [
				{ name: "Good", reviewMode: "agent-end" },
				{ name: "Failing", reviewMode: "agent-end", instructions: "failing-reviewer" },
			],
		});
		await f.boundary("Original");
		expect(f.primary.hasQueuedMessages()).toBe(true);
		expect(f.events().at(-1)).toEqual({ type: "advisor_review", phase: "end", outcome: "continuing" });
	});

	it("F6: deferred cards win over revised_unchecked", async () => {
		const f = fixture({ notes: ["concern"] });
		await f.boundary("Original");
		f.continue();
		const advise = f.session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
		if (!(advise instanceof AdviseTool)) throw new Error("Missing advise tool");
		advise.beginUpdate(true);
		await advise.execute("late-nit", { note: "A distinct deferred nit", severity: "nit" });
		await f.boundary("Revision");
		expect(f.events().at(-1)).toEqual({ type: "advisor_review", phase: "end", outcome: "notes" });
	});

	it.each([
		{ failure: true, reason: "reviewer halted" },
		{ failure: "quota" as const, reason: "quota exhausted" },
	])("R2: unavailable sync reviewer reports unchecked on the next boundary: $reason", async ({ failure, reason }) => {
		const f = fixture({ failure, configs: [{ name: "Unavailable", instructions: "failing-reviewer" }] });
		await f.boundary("First answer");
		await f.session.waitForAdvisorCatchup(2_000, { waitThroughRecovery: true });
		f.clearEvents();
		await f.boundary("Second answer");
		expect(f.events()).toEqual([{ type: "advisor_review", phase: "end", outcome: "unchecked", reason }]);
	});

	it("R2: a failed render reports unchecked without claiming a review was dispatched", async () => {
		const f = fixture();
		await f.boundary("First answer");
		f.clearEvents();
		f.primary.state.messages.push({
			role: "user",
			get content(): string {
				throw new Error("poisoned render");
			},
			timestamp: 2,
		});
		try {
			await f.boundary("Second answer");
			expect(f.reviews()).toBe(1);
			expect(f.events()).toEqual([
				{ type: "advisor_review", phase: "end", outcome: "unchecked", reason: "reviewer failed" },
			]);
		} finally {
			f.primary.replaceMessages([]);
		}
	});

	it("R2: a throwing synchronous reviewer reports unchecked", async () => {
		const f = fixture();
		vi.spyOn(AdvisorRuntime.prototype, "onTurnEnd").mockImplementation(() => {
			throw new Error("dispatch failed");
		});
		await f.boundary("Answer");
		expect(f.events()).toEqual([
			{ type: "advisor_review", phase: "end", outcome: "unchecked", reason: "reviewer failed" },
		]);
	});

	it("R3: terminal status precedes the preserved advisor card without a start event", async () => {
		const f = fixture({ notes: ["concern"] });
		await f.boundary("Original");
		f.continue();
		f.clearEvents();
		const advise = f.session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
		if (!(advise instanceof AdviseTool)) throw new Error("Missing advise tool");
		advise.beginUpdate(true);
		await advise.execute("late-nit", { note: "The revision lacks an audit column index.", severity: "nit" });
		await f.boundary("Revision");
		await f.session.waitForAdvisorCatchup(2_000);
		const events = f.allEvents();
		const status = events.findIndex(event => event.type === "advisor_review" && event.phase === "end");
		const card = events.findIndex(
			event =>
				event.type === "message_start" && event.message.role === "custom" && event.message.customType === "advisor",
		);
		expect(status).toBeGreaterThanOrEqual(0);
		expect(card).toBeGreaterThan(status);
	});
});
