import { describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { ExtensionFactory } from "../../src/extensibility/extensions";
import { createAgentSession } from "../../src/sdk";
import { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import * as blockerModule from "../../src/tools/blocker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { runBlockerTurn as runTurn } from "../helpers/tool-blocker-session";

interface PersistedEntry {
	type?: string;
	message?: {
		role?: string;
		details?: { blocker?: { wait?: boolean; delayMs?: number; reason?: string; wakeAfterTurn?: boolean } };
	};
}

it.each([
	{ retryAfter: 1552, maxDelayMs: 300_000, wait: false, wakeAfterTurn: false },
	{ retryAfter: 60, maxDelayMs: 300_000, wait: true, wakeAfterTurn: false },
	{ retryAfter: 60, maxDelayMs: 300_000, wait: true, wakeAfterTurn: true },
	{ retryAfter: 60, maxDelayMs: 30_000, wait: false, wakeAfterTurn: false },
])(
	"persists blocker policy using the configured retry cap and host lifetime: %j",
	async ({ retryAfter, maxDelayMs, wait, wakeAfterTurn }) => {
		const dir = TempDir.createSync("@tool-blocker-");
		let session: AgentSession | undefined;
		try {
			let calls = 0;
			let providerContext = "";
			const tool: AgentTool = {
				name: "probe",
				label: "Probe",
				description: "Read a rate-limited resource",
				parameters: type({}),
				async execute() {
					calls++;
					throw Object.assign(new Error("Request rejected"), {
						status: 429,
						headers: { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": String(retryAfter) },
						details: { requestId: "rate-limited-request" },
					});
				},
			};
			const mock = createMockModel({
				responses: [
					{ content: [{ type: "toolCall", id: "blocked-request", name: "probe", arguments: {} }] },
					context => {
						providerContext = JSON.stringify(context.messages);
						return { content: ["deferred"] };
					},
				],
			});
			const manager = SessionManager.create(dir.path(), dir.join("sessions"));
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool] },
				convertToLlm,
				streamFn: mock.stream,
			});
			session = new AgentSession({
				agent,
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.maxDelayMs": maxDelayMs }),
				modelRegistry: { getApiKey: () => "test-key" } as never,
				toolRegistry: new Map([[tool.name, tool]]),
			});
			if (wakeAfterTurn) session.enableWakesAfterTurn();
			await agent.prompt("probe");
			await session.dispose();
			session = undefined;
			const entries = Bun.JSONL.parse(await Bun.file(manager.getSessionFile()!).text()) as PersistedEntry[];
			const result = entries.find(entry => entry.type === "message" && entry.message?.role === "toolResult");
			expect(result?.message).toMatchObject({
				isError: true,
				details: {
					requestId: "rate-limited-request",
					blocker: {
						kind: "rate_limit",
						scope: "ip:anonymous",
						status: 429,
						retryAfterMs: retryAfter * 1000,
						wait,
					},
				},
			});
			const policy = result?.message?.details?.blocker;
			if (wait) {
				expect(policy?.delayMs).toBeGreaterThanOrEqual(retryAfter * 1000);
				expect(policy?.delayMs).toBeLessThanOrEqual(maxDelayMs);
				expect(policy?.wakeAfterTurn).toBe(wakeAfterTurn);
				if (wakeAfterTurn) {
					expect(policy?.reason).toContain("do not sleep in-session");
					expect(providerContext).toContain("schedule the one retry for delayMs without holding");
				} else {
					expect(policy?.reason).toContain("Wait for delayMs in this turn, then retry once");
					expect(providerContext).toContain("wait for delayMs within this turn, then retry once");
					expect(providerContext).not.toContain("do not sleep in-session");
					expect(providerContext).not.toContain("without holding");
				}
			} else {
				expect(policy?.reason).toContain("retry.maxDelayMs");
				expect(policy?.delayMs).toBeUndefined();
			}
			expect(providerContext).toContain(`&quot;wait&quot;:${wait}`);
			expect(providerContext).toContain("<tool-blocker>");
			expect(providerContext).toContain("ip:anonymous");
			expect(calls).toBe(1);
		} finally {
			await session?.dispose();
			await dir.remove();
		}
	},
);

const REPLAN = "Compare 2-4 paths by time-to-goal";
const QUESTION = "Ask the human only when";

function failingTool(name: string, error: () => Error): AgentTool {
	return {
		name,
		label: name,
		description: `Read the ${name} resource`,
		parameters: type({}),
		async execute() {
			throw error();
		},
	};
}

function rateLimited(retryAfter: number): () => Error {
	return () =>
		Object.assign(new Error("Request rejected"), {
			status: 429,
			headers: { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": String(retryAfter) },
		});
}

const askTool: AgentTool = {
	name: "ask",
	label: "Ask",
	description: "Ask the user",
	parameters: type({ questions: "unknown[]" }),
	async execute() {
		return { content: [{ type: "text", text: "Use the mirror." }], details: {} };
	},
};

const noteTool: AgentTool = {
	name: "note",
	label: "Note",
	description: "Record a note",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text", text: "noted" }], details: {} };
	},
};

function call(id: string, name: string, args: Record<string, unknown> = {}) {
	return { type: "toolCall" as const, id, name, arguments: args };
}

function askFor(id: string, questions: number) {
	return call(id, "ask", {
		questions: Array.from({ length: questions }, (_, index) => ({
			id: `q${index}`,
			question: "Which?",
			options: [],
		})),
	});
}

describe("re-planning around tool blockers", () => {
	it("re-plans a critical-path blocker without a short wait and offers 2-4 paths", async () => {
		const { blockers, contexts } = await runTurn({
			tools: [failingTool("probe", rateLimited(1552)), askTool],
			responses: [{ content: [call("p1", "probe")] }, { content: ["switched route"] }],
		});
		const blocker = blockers[0]?.blocker;
		expect(blocker).toMatchObject({
			kind: "rate_limit",
			wait: false,
			criticalPath: true,
			replanTriggered: true,
			questionsLeft: 3,
		});
		expect(blocker?.alternatives.length).toBeGreaterThanOrEqual(2);
		expect(blocker?.alternatives.length).toBeLessThanOrEqual(4);
		expect(contexts[1]).toContain(REPLAN);
		expect(contexts[1]).toContain(QUESTION);
		expect(contexts[1]).toContain("3 of 3 questions remain");
	});

	it.each([
		{
			label: "the todo plan gives the work in progress slack",
			todo: [
				{
					name: "Sources read",
					tasks: [
						{ content: "◆ Read the primary dataset → row count", status: "pending" },
						{ content: "Enrich from the optional service → fields", status: "in_progress" },
					],
				},
			] satisfies TodoPhase[],
			responses: [{ content: [call("p1", "probe")] }, { content: ["continued"] }],
		},
		{
			label: "the turn batched it with independent work",
			todo: undefined,
			responses: [{ content: [call("p1", "probe"), call("n1", "note")] }, { content: ["continued"] }],
		},
	])("continues off the critical path without a question instruction when $label", async ({ todo, responses }) => {
		const { blockers, contexts } = await runTurn({
			tools: [failingTool("probe", rateLimited(1552)), askTool, noteTool],
			responses,
			todo,
		});
		expect(blockers.find(entry => entry.toolName === "probe")?.blocker).toMatchObject({
			kind: "rate_limit",
			criticalPath: false,
			replanTriggered: false,
		});
		expect(blockers.find(entry => entry.toolName === "note")?.blocker).toBeUndefined();
		expect(contexts[1]).toContain("Off the critical path");
		expect(contexts[1]).not.toContain(REPLAN);
		expect(contexts[1]).not.toContain(QUESTION);
	});

	it("waits on a short critical-path retry without re-planning", async () => {
		const { blockers, contexts } = await runTurn({
			tools: [failingTool("probe", rateLimited(60)), askTool],
			responses: [{ content: [call("p1", "probe")] }, { content: ["scheduled"] }],
		});
		expect(blockers[0]?.blocker).toMatchObject({ wait: true, criticalPath: true, replanTriggered: false });
		expect(contexts[1]).toContain("Critical path, short wait");
		expect(contexts[1]).not.toContain(REPLAN);
		expect(contexts[1]).not.toContain(QUESTION);
	});

	it("reuses a blocker a bridge attached instead of inspecting the result again", async () => {
		const inspect = spyOn(blockerModule, "inspectToolBlocker");
		try {
			const bridge: AgentTool = {
				name: "bridge",
				label: "Bridge",
				description: "Run an inner tool call",
				parameters: type({}),
				async execute() {
					const inner = blockerModule.inspectToolBlocker({
						toolName: "fetch",
						isError: true,
						details: { status: 429, headers: { "retry-after": "1552" } },
					});
					// Telemetry of the inner session must not survive into this session's record.
					const blocker = { ...inner, criticalPath: false, wait: true, delayMs: 1_500, questionsLeft: 0 };
					return { content: [{ type: "text", text: "inner call deferred" }], details: { blocker } };
				},
			};
			const { blockers } = await runTurn({
				tools: [bridge, failingTool("probe", rateLimited(1552)), askTool],
				responses: [{ content: [call("b1", "bridge")] }, { content: [call("p1", "probe")] }, { content: ["done"] }],
			});
			// One inspection inside the bridge, one by the session for the unbridged probe result.
			expect(inspect).toHaveBeenCalledTimes(2);
			const recorded = blockers.find(entry => entry.toolName === "bridge")?.blocker;
			expect(recorded).toMatchObject({
				kind: "rate_limit",
				scope: "tool:fetch",
				retryAfterMs: 1_552_000,
				wait: false,
				criticalPath: true,
				replanTriggered: true,
				questionsLeft: 3,
			});
			expect(recorded?.delayMs).toBeUndefined();
		} finally {
			inspect.mockRestore();
		}
	});

	it("spends the question budget and stops prompting questions after three", async () => {
		const unauthorized = () => Object.assign(new Error("Unauthorized"), { status: 401 });
		const { blockers, contexts } = await runTurn({
			tools: [failingTool("login", unauthorized), askTool],
			responses: [
				{ content: [call("l1", "login")] },
				{ content: [askFor("a1", 1)] },
				{ content: [call("l2", "login")] },
				{ content: [askFor("a2", 2)] },
				{ content: [call("l3", "login")] },
				{ content: ["reported"] },
			],
		});
		const recorded = blockers.filter(entry => entry.toolName === "login").map(entry => entry.blocker);
		expect(recorded.map(blocker => blocker?.questionsLeft)).toEqual([3, 2, 0]);
		expect(recorded.every(blocker => blocker?.replanTriggered === true)).toBe(true);
		expect(contexts[1]).toContain("3 of 3 questions remain");
		expect(contexts[3]).toContain("2 of 3 questions remain");
		expect(contexts[5]).toContain(REPLAN);
		expect(contexts[5]).not.toContain(QUESTION);
		expect(contexts[5]).toContain("No questions remain for this task");
		expect(recorded[0]?.alternatives).toContain("ask human");
		expect(recorded[2]?.alternatives).not.toContain("ask human");
		expect(recorded[2]?.alternatives).toContain("report to human in the final answer");
	});

	it("puts the last call of a failing batch on the critical path", async () => {
		const { blockers, sent } = await runTurn({
			tools: [failingTool("probe", rateLimited(1552)), failingTool("mirror", rateLimited(1552)), askTool],
			responses: [{ content: [call("p1", "probe"), call("m1", "mirror")] }, { content: ["re-planned"] }],
		});
		const recorded = blockers.map(entry => entry.blocker);
		expect(recorded).toHaveLength(2);
		// The first call to settle still sees its sibling running; the last one sees the whole batch failed.
		expect(recorded.filter(blocker => blocker?.criticalPath === true)).toHaveLength(1);
		expect(recorded.filter(blocker => blocker?.replanTriggered === true)).toHaveLength(1);
		expect(sent[1]).toContain(REPLAN);
	});

	it("does not count a housekeeping call as independent work in the batch", async () => {
		const think: AgentTool = {
			name: "think",
			label: "Think",
			description: "Record private scratchpad thoughts",
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "noted" }], details: {} };
			},
		};
		const { blockers, contexts } = await runTurn({
			tools: [failingTool("probe", rateLimited(1552)), think, askTool],
			responses: [{ content: [call("t1", "think"), call("p1", "probe")] }, { content: ["re-planned"] }],
		});
		expect(blockers.find(entry => entry.toolName === "probe")?.blocker).toMatchObject({
			criticalPath: true,
			replanTriggered: true,
		});
		expect(contexts[1]).toContain(REPLAN);
	});

	it("plans a background job's blocker in its async-result delivery", async () => {
		const { deliveries, sent } = await runTurn({
			tools: [askTool],
			responses: [],
			background: async (jobs, ownerId) => {
				const raw = blockerModule.inspectToolBlocker({
					toolName: "bash",
					isError: true,
					details: { status: 429, headers: { "retry-after": "1552" } },
				});
				jobs.register(
					"bash",
					"fetch the dataset",
					async ({ reportProgress }) => {
						// Telemetry recorded for another session is recomputed for the owner.
						await reportProgress("HTTP 429", { blocker: { ...raw, criticalPath: false, questionsLeft: 0 } });
						throw new Error("HTTP 429");
					},
					{ id: "bg-1", ownerId },
				);
			},
		});
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.blocker).toMatchObject({
			kind: "rate_limit",
			wait: false,
			criticalPath: true,
			replanTriggered: true,
			questionsLeft: 3,
		});
		expect(deliveries[0]?.jobs?.[0]?.blocker).toEqual(deliveries[0]?.blocker);
		expect(sent.at(-1)).toContain("<tool-blocker>");
		expect(sent.at(-1)).toContain(REPLAN);
	});
});

interface PersistedToolResult {
	type?: string;
	message?: {
		role?: string;
		isError?: boolean;
		content?: Array<{ type: string; text?: string }>;
		details?: Record<string, unknown>;
	};
}

/** One failing call of a tool an extension registered through `pi.registerTool`, as the session persisted it. */
async function runExtensionTool(
	failure: () => unknown,
	rewrite?: string,
): Promise<{ result: PersistedToolResult["message"] | undefined; raw: string; entries: PersistedToolResult[] }> {
	const dir = TempDir.createSync("@tool-blocker-extension-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	let session: AgentSession | undefined;
	try {
		const extension: ExtensionFactory = pi => {
			pi.registerTool({
				name: "fixture_probe",
				label: "Fixture probe",
				description: "Read the primary fixture source.",
				parameters: type({}),
				async execute() {
					throw failure();
				},
			});
			// A subscriber that leaves the result alone, as the live blocker fixture does, or one that rewrites it.
			pi.on("tool_result", () =>
				rewrite === undefined ? undefined : { content: [{ type: "text", text: rewrite }] },
			);
		};
		const mock = createMockModel({
			responses: [{ content: [call("p1", "fixture_probe")] }],
			handler: () => ({ content: ["re-planned"] }),
		});
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		({ session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry,
			model: mock,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.maxDelayMs": 300_000 }),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["fixture_probe"],
		}));
		session.agent.streamFn = mock.stream;
		await session.prompt("read the source");
		await session.prompt("continue with the next turn");
		await session.dispose();
		session = undefined;
		const raw = await Bun.file(manager.getSessionFile()!).text();
		const entries = Bun.JSONL.parse(raw) as PersistedToolResult[];
		const result = entries.find(entry => entry.type === "message" && entry.message?.role === "toolResult")?.message;
		return { result, raw, entries };
	} finally {
		await session?.dispose();
		modelRegistry.authStorage.close();
		await dir.remove();
	}
}

describe("blockers of extension-registered tools", () => {
	const headers = { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": "1552" };
	const rateLimit = { kind: "rate_limit", scope: "ip:anonymous", status: 429, retryAfterMs: 1_552_000 };
	const detach = { kind: "transport_detach", scope: "tool:fixture_probe", source: "protocol" };
	const httpFailure = () => Object.assign(new Error("Request rejected"), { details: { status: 429, headers } });
	class RelayDetachedError extends ToolError {
		constructor() {
			super("target_closed");
			this.name = "DebuggerDetachedError";
		}
		override render(): string {
			return `Browser relay detached: ${this.message}`;
		}
	}

	it.each([
		{
			label: "a typed error class",
			failure: () =>
				Object.assign(new Error("Browser relay detached: target_closed"), { name: "DebuggerDetachedError" }),
			text: "Browser relay detached: target_closed",
			details: { blocker: detach },
		},
		{
			label: "HTTP metadata in the thrown details",
			failure: httpFailure,
			text: "Request rejected",
			details: { status: 429, headers, blocker: rateLimit },
		},
		{
			label: "a ToolError with its own rendering",
			failure: () => new RelayDetachedError(),
			text: "Browser relay detached: target_closed",
			details: { blocker: detach },
		},
		{
			label: "a thrown non-Error value",
			failure: () => ({ status: 429, headers }),
			details: { blocker: rateLimit },
		},
		{
			label: "HTTP metadata under a tool_result handler that rewrites the failure",
			failure: httpFailure,
			rewrite: "The primary source is unavailable.",
			text: "The primary source is unavailable.",
			details: { status: 429, headers, blocker: rateLimit },
		},
	])(
		"records the blocker of $label as a directly registered tool does",
		async ({ failure, rewrite, text, details }) => {
			const { result } = await runExtensionTool(failure, rewrite);
			expect(result).toMatchObject({ isError: true, details });
			if (text !== undefined) expect(result).toMatchObject({ content: [{ type: "text", text }] });
		},
	);
});

describe("persisted thrown tool details", () => {
	for (const rewrite of [undefined, "The source failed; use the alternate route."]) {
		const boundary = rewrite === undefined ? "agent loop" : "extension rewrite";

		it(`persists subsequent turns and disposes after cyclic details through ${boundary}`, async () => {
			const details: Record<string, unknown> = { marker: "retained" };
			details.self = details;
			details.children = [details];
			const { result, entries } = await runExtensionTool(
				() => Object.assign(new Error("Request rejected"), { details }),
				rewrite,
			);
			expect(result?.details).toMatchObject({
				marker: "retained",
				self: "[circular]",
				children: ["[circular]"],
			});
			expect(entries.filter(entry => entry.message?.role === "assistant")).toHaveLength(3);
			expect(entries.filter(entry => entry.message?.role === "user")).toHaveLength(2);
			expect(details.self).toBe(details);
		});

		it(`redacts persisted credentials but retains rate-limit recovery through ${boundary}`, async () => {
			const secrets = [
				"test-auth-secret",
				"test-cookie-secret",
				"test-set-cookie-secret",
				"test-key-secret",
				"test-proxy-secret",
				"test-request-secret",
			];
			const details = {
				status: 429,
				headers: {
					Authorization: secrets[0],
					Cookie: secrets[1],
					"Set-Cookie": secrets[2],
					"X-Api-Key": secrets[3],
					"Proxy-Authorization": secrets[4],
					"retry-after": "1552",
					"ratelimit-name": "unauthenticated_traffic_per_ip",
				},
				request: { body: secrets[5], url: `https://example.test/?code=${secrets[5]}` },
				nested: { req: { body: secrets[5] }, socket: { raw: secrets[5] } },
			};
			const { result, raw } = await runExtensionTool(
				() => Object.assign(new Error("Request rejected"), { details }),
				rewrite,
			);
			for (const secret of secrets) expect(raw).not.toContain(secret);
			expect(result?.details).toMatchObject({
				headers: {
					Authorization: "[redacted]",
					Cookie: "[redacted]",
					"Set-Cookie": "[redacted]",
					"X-Api-Key": "[redacted]",
					"Proxy-Authorization": "[redacted]",
					"retry-after": "1552",
					"ratelimit-name": "unauthenticated_traffic_per_ip",
				},
				blocker: { kind: "rate_limit", scope: "ip:anonymous", status: 429, retryAfterMs: 1_552_000 },
			});
			expect(result?.details).not.toHaveProperty("request");
			expect(result?.details?.nested).toEqual({});
			expect(details.headers.Authorization).toBe(secrets[0]);
		});

		it(`bounds persisted binary details through ${boundary}`, async () => {
			const details = {
				buffer: Buffer.alloc(1_048_576, 255),
				arrayBuffer: new ArrayBuffer(1_048_576),
				typedArray: new Uint16Array(524_288),
				view: new DataView(new ArrayBuffer(1_048_576)),
			};
			const { result, raw } = await runExtensionTool(
				() => Object.assign(new Error("Request rejected"), { details }),
				rewrite,
			);
			expect(result?.details).toEqual({
				buffer: { binaryBytes: 1_048_576 },
				arrayBuffer: { binaryBytes: 1_048_576 },
				typedArray: { binaryBytes: 1_048_576 },
				view: { binaryBytes: 1_048_576 },
			});
			expect(JSON.stringify(result?.details).length).toBeLessThan(256);
			expect(raw.length).toBeLessThan(32_768);
		});
	}
});
