import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

it("preserves thrown tool details for the hook and emitted transcript without executing the tool twice", async () => {
	const details = {
		status: 429,
		headers: { "retry-after": "1552", authorization: "test-auth-secret" },
		requestId: "request-1",
	};
	const sanitized = { ...details, headers: { ...details.headers, authorization: "[redacted]" } };
	const failure = Object.assign(new Error("request rejected"), { details });
	let calls = 0;
	const tool: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "Read a protected resource",
		parameters: type({}),
		async execute() {
			calls++;
			throw failure;
		},
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "blocked-call", name: "probe", arguments: {} }] },
			{ content: ["deferred"] },
		],
	});
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model, tools: [tool], systemPrompt: ["Test"] },
		afterToolCall(ctx) {
			expect(ctx.caughtError).toBe(failure);
			expect(ctx.result.details).toEqual(sanitized);
			expect((ctx.caughtError as typeof failure).details.headers.authorization).toBe("test-auth-secret");
			expect(ctx.isError).toBe(true);
			return { additionalContext: "Use another authorized route" };
		},
	});
	await agent.prompt("probe");
	const result = agent.state.messages.find(message => message.role === "toolResult");
	expect(result).toMatchObject({ role: "toolResult", toolCallId: "blocked-call", details: sanitized, isError: true });
	expect(agent.state.messages.find(message => message.role === "developer")).toMatchObject({
		content: [{ type: "text", text: "Use another authorized route" }],
	});
	expect(calls).toBe(1);
});

it("retains the tool details when the post-tool hook itself throws", async () => {
	const tool: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "Read a resource",
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: { requestId: "already-executed" } };
		},
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "hook-failure", name: "probe", arguments: {} }] },
			{ content: ["stopped"] },
		],
	});
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model, tools: [tool], systemPrompt: ["Test"] },
		afterToolCall() {
			throw new Error("hook failed");
		},
	});
	await agent.prompt("probe");
	expect(agent.state.messages.find(message => message.role === "toolResult")).toMatchObject({
		isError: true,
		details: { requestId: "already-executed" },
		content: [{ type: "text", text: "hook failed" }],
	});
});

it.each(["invalid details", 42, ["invalid details"]])("rejects non-object thrown details: %j", async details => {
	const tool: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "Read a resource",
		parameters: type({}),
		async execute() {
			throw Object.assign(new Error("rejected"), { details });
		},
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "invalid-details", name: "probe", arguments: {} }] },
			{ content: ["stopped"] },
		],
	});
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model, tools: [tool], systemPrompt: ["Test"] },
	});
	await agent.prompt("probe");
	expect(agent.state.messages.find(message => message.role === "toolResult")).toMatchObject({
		isError: true,
		details: {},
	});
});

it("sanitizes details thrown by the post-tool hook", async () => {
	const details: Record<string, unknown> = { headers: { cookie: "test-hook-cookie" }, buffer: Buffer.alloc(1024) };
	details.self = details;
	const tool: AgentTool = {
		name: "probe",
		label: "Probe",
		description: "Read a resource",
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "hook-failure", name: "probe", arguments: {} }] },
			{ content: ["stopped"] },
		],
	});
	const agent = new Agent({
		streamFn: mock.stream,
		initialState: { model: mock.model, tools: [tool], systemPrompt: ["Test"] },
		afterToolCall() {
			throw Object.assign(new Error("hook failed"), { details });
		},
	});
	await agent.prompt("probe");
	expect(agent.state.messages.find(message => message.role === "toolResult")).toMatchObject({
		isError: true,
		details: { headers: { cookie: "[redacted]" }, buffer: { binaryBytes: 1024 }, self: "[circular]" },
	});
});
