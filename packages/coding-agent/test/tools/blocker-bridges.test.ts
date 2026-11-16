import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { MAX_STATUS_EVENTS, type EvalToolDetails } from "@oh-my-pi/pi-tui/tools/eval";
import { isRecord } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { jsBackend } from "../../src/eval";
import { runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import { callSessionTool, type JsStatusEvent } from "../../src/eval/js/tool-bridge";
import type { EvalPreludeDefinition } from "../../src/eval/preludes";
import type { CustomToolContext } from "../../src/extensibility/custom-tools/types";
import { MCPTransportError } from "../../src/mcp/errors";
import { MCPTool } from "../../src/mcp/tool-bridge";
import type { MCPServerConnection, MCPToolCallResult } from "../../src/mcp/types";
import { buildAsyncResultBatchMessage } from "../../src/session/async-job-delivery";
import type { ToolSession } from "../../src/tools";
import { inspectToolBlocker, shouldWaitForBlocker, type BlockerRecord } from "../../src/tools/blocker";
import { createBrowserPrelude } from "../../src/tools/browser";
import { CmuxSocketClient } from "../../src/tools/browser/cmux/socket-client";
import { acquireBrowser } from "../../src/tools/browser/registry";
import { acquireTab, releaseTab } from "../../src/tools/browser/tab-supervisor";
import { createComputerPrelude } from "../../src/tools/computer";
import type { ComputerWorkerInbound, ComputerWorkerOutbound } from "../../src/tools/computer/protocol";
import { ComputerSupervisor, type ComputerWorkerHandle } from "../../src/tools/computer/supervisor";
import { EvalTool } from "../../src/tools/eval";
import { WriteTool } from "../../src/tools/write";
import { BashTool } from "../../src/tools/bash";
import { WaitTool } from "../../src/tools/wait";
import { snapshotJobs } from "../../src/async/job-control";
import { dispatchXdevTool, type XdevState } from "../../src/tools/xdev";
import { runBlockerTurn } from "../helpers/tool-blocker-session";

const headers = { "ratelimit-name": "unauthenticated_traffic_per_ip", "retry-after": "1552" };
const fault =
	"HTTP/2 429\r\nratelimit-name: unauthenticated_traffic_per_ip\r\nretry-after: 1552\r\n\r\nToo many requests";
const now = 1_800_000_000_000;

function direct(): BlockerRecord {
	const result = inspectToolBlocker({ toolName: "bash", isError: true, text: fault });
	if (!result) throw new Error("fixture was not recognized");
	return result;
}

function equivalent(value: unknown): void {
	expect(value).toEqual(direct());
	const blocker = inspectToolBlocker({ toolName: "test", isError: true, details: { blocker: value } });
	if (!blocker) throw new Error("missing blocker");
	expect(shouldWaitForBlocker(blocker, { maxDelayMs: 300_000, now })).toEqual({
		wait: false,
		reason: "Defer: retry time exceeds retry.maxDelayMs",
	});
}

function blockerOf(value: unknown): unknown {
	if (!isRecord(value) || !isRecord(value.details)) throw new Error("missing result details");
	return value.details.blocker;
}

function faultResult(): AgentToolResult {
	return { content: [{ type: "text", text: fault }], isError: true, details: { exitCode: 22 } };
}

function tool(execute: AgentTool["execute"] = async () => faultResult()): AgentTool {
	return { name: "bash", label: "Bash", description: "fixture", parameters: type({}), execute };
}

function session(inner = tool()): ToolSession {
	return {
		cwd: import.meta.dir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "computer.enabled": true }),
		getToolByName: name => (name === inner.name ? inner : undefined),
	};
}

function xdev(inner: AgentTool): XdevState {
	return {
		tools: new Map([[inner.name, inner]]),
		mountedNames: new Set([inner.name]),
		builtInNames: new Set([inner.name]),
		isActive: () => false,
	};
}

async function mcp(result: MCPToolCallResult | Error) {
	const connection = {
		name: "gitlab",
		transport: {
			request: async () => {
				if (result instanceof Error) throw result;
				return result;
			},
		},
	} as unknown as MCPServerConnection;
	return new MCPTool(connection, { name: "request", inputSchema: { type: "object" } }).execute(
		"mcp",
		{},
		undefined,
		{} as CustomToolContext,
	);
}

/** IPC fixture: a real supervisor receives a worker call; no desktop or native input is opened. */
class ToolCallingWorker implements ComputerWorkerHandle {
	#listener?: (message: ComputerWorkerOutbound) => void;
	#runId = "";
	constructor(
		readonly failRun: boolean,
		readonly args: Record<string, unknown> = {},
	) {}
	send(message: ComputerWorkerInbound): void {
		if (message.type === "run") {
			this.#runId = message.id;
			queueMicrotask(() =>
				this.#listener?.({ type: "tool-call", runId: message.id, id: "inner", name: "bash", args: this.args }),
			);
		} else if (message.type === "tool-reply") {
			queueMicrotask(() =>
				this.#listener?.(
					this.failRun
						? {
								type: "result",
								id: this.#runId,
								ok: false,
								error: {
									name: "Error",
									message: "worker failed after inner call",
									isAbort: false,
									isToolError: false,
								},
							}
						: {
								type: "result",
								id: this.#runId,
								ok: true,
								payload: { displays: [], screenshots: [], returnValue: "caught" },
							},
				),
			);
		} else if (message.type === "close") {
			queueMicrotask(() => this.#listener?.({ type: "closed" }));
		}
	}
	onMessage(handler: (message: ComputerWorkerOutbound) => void): () => void {
		this.#listener = handler;
		queueMicrotask(() => handler({ type: "ready" }));
		return () => {
			this.#listener = undefined;
		};
	}
	onError(): () => void {
		return () => {};
	}
	async terminate(): Promise<void> {}
}

afterEach(() => vi.restoreAllMocks());

// Freeze only the clock; retry jitter is irrelevant because this fault must defer, never wait.
function freezeClock(): void {
	vi.spyOn(Date, "now").mockReturnValue(now);
}

/** Only the backend socket is mocked: tab.run executes its JavaScript and nested tool bridge. */
async function browserRun(s: ToolSession, code: string, events: JsStatusEvent[] = []): Promise<unknown> {
	vi.spyOn(CmuxSocketClient.prototype, "connect").mockResolvedValue(undefined);
	vi.spyOn(CmuxSocketClient.prototype, "close").mockImplementation(() => undefined);
	vi.spyOn(CmuxSocketClient.prototype, "request").mockImplementation(async method => {
		switch (method) {
			case "browser.open_split":
				return { surface_id: "blocker-in-process", url: "about:blank" };
			case "browser.url.get":
				return { url: "about:blank" };
			case "browser.eval":
				return { value: "" };
			default:
				return {};
		}
	});
	const prelude = createBrowserPrelude(s);
	s.getEvalPreludes = () => [prelude];
	const browser = await acquireBrowser(
		{ kind: "cmux", socketPath: "/tmp/omp-blocker-in-process.sock" },
		{ cwd: s.cwd },
	);
	const name = "blocker-in-process";
	try {
		await acquireTab(name, browser, { timeoutMs: 5_000 });
		return await callSessionTool(
			"__prelude__",
			{ name: "browser", parameters: { action: "run", name, code } },
			{ session: s, emitStatus: event => events.push(event) },
		);
	} finally {
		await releaseTab(name);
	}
}

function bridgeResult(value: unknown): AgentToolResult {
	if (!isRecord(value) || !isRecord(value.details)) throw new Error("missing bridge result details");
	return { content: [{ type: "text", text: "handled" }], details: value.details };
}

function decision(blocker: BlockerRecord | undefined) {
	if (!blocker) throw new Error("missing persisted blocker");
	const { kind, scope, wait, criticalPath, replanTriggered } = blocker;
	return { kind, scope, wait, criticalPath, replanTriggered };
}

const metamorphicFaults: Array<{
	label: string;
	text: string;
	kind: BlockerRecord["kind"];
	scope: string;
	wait: boolean;
}> = [
	{ label: "GitLab per-IP 429 / 1552s", text: fault, kind: "rate_limit", scope: "ip:anonymous", wait: false },
	{
		label: "short per-IP 429 / 30s",
		text: fault.replace("1552", "30"),
		kind: "rate_limit",
		scope: "ip:anonymous",
		wait: true,
	},
	{
		label: "401 sign-in",
		text: "HTTP/2 401\r\ncontent-type: text/plain\r\n\r\nSign in",
		kind: "auth_required",
		scope: "tool:bash",
		wait: false,
	},
	{
		label: "timeout",
		text: "curl: (28) Connection timed out after 2005 milliseconds",
		kind: "timeout",
		scope: "tool:bash",
		wait: false,
	},
];

async function persistedResult(
	name: string,
	execute: () => Promise<AgentToolResult>,
): Promise<BlockerRecord | undefined> {
	let observed: unknown;
	const wrapped = {
		...tool(async () => {
			try {
				const result = await execute();
				observed = result;
				return result;
			} catch (error) {
				observed = String(error);
				throw error;
			}
		}),
		name,
	};
	const { blockers } = await runBlockerTurn({
		tools: [wrapped],
		responses: [{ content: [{ type: "toolCall", id: "fault", name, arguments: {} }] }, { content: ["continued"] }],
	});
	expect(blockers).toHaveLength(1);
	expect(blockers[0]?.blocker, `${name}: ${JSON.stringify(observed)}`).toBeDefined();
	return blockers[0]?.blocker;
}

describe("blocker bridge metamorphism", () => {
	it.each(metamorphicFaults)(
		"persists the same bash-origin fault and policy across every bridge: $label",
		async fixture => {
			freezeClock();
			const s = session();
			s.settings = Settings.isolated({ "computer.enabled": true, "launch.enabled": false });
			const bash = new BashTool(s);
			s.getToolByName = name => (name === "bash" ? (bash as unknown as AgentTool) : undefined);
			// All fault strings are fixed fixtures without a shell quote. No network or wall-clock timeout is used.
			expect(fixture.text).not.toContain("'");
			const args = { command: `printf '%s\\n' '${fixture.text}'; exit 22` };
			const expected = {
				kind: fixture.kind,
				scope: fixture.scope,
				wait: fixture.wait,
				criticalPath: true,
				replanTriggered: !fixture.wait,
			};
			const directRecord = await persistedResult("bash", () => bash.execute("direct", args));
			expect(decision(directRecord)).toEqual(expected);

			vi.spyOn(jsBackend, "checkAvailability").mockResolvedValue({ ok: true });
			vi.spyOn(jsBackend, "execute").mockImplementation(async (_code, options) => {
				const events: JsStatusEvent[] = [];
				await callSessionTool("bash", args, {
					session: options.session,
					emitStatus: event => {
						events.push(event);
						options.onStatus?.(event);
					},
				});
				return {
					output: "handled",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					artifactId: undefined,
					totalLines: 1,
					totalBytes: 7,
					outputLines: 1,
					outputBytes: 7,
					displayOutputs: events.map(event => ({ type: "status" as const, event })),
				};
			});
			const routes: Array<{ name: string; execute: () => Promise<AgentToolResult> }> = [
				{
					name: "eval",
					execute: () =>
						new EvalTool(s).execute("eval", { language: "js", code: `await tool.bash(${JSON.stringify(args)})` }),
				},
				{
					name: "browser",
					execute: async () =>
						bridgeResult(await browserRun(s, `await tool.bash(${JSON.stringify(args)}); return "handled";`)),
				},
				{
					name: "computer",
					execute: async () => {
						const supervisor = new ComputerSupervisor(
							s,
							() => new ToolCallingWorker(false, args),
							{ startMs: 1000, closeMs: 1000 },
							callSessionTool,
							{ read: () => 0, forget: () => {} },
						);
						const prelude = createComputerPrelude(s, () => supervisor);
						s.getEvalPreludes = () => [prelude];
						try {
							return bridgeResult(
								await callSessionTool(
									"__prelude__",
									{
										name: "computer",
										parameters: {
											action: "run",
											code: `await tool.bash(${JSON.stringify(args)})`,
											read_only: true,
										},
									},
									{ session: s },
								),
							);
						} finally {
							await supervisor.close();
						}
					},
				},
				{
					name: "mcp__gitlab_request",
					execute: async () => {
						// A server carrying the SAME bash-origin failure must retain its original scope.
						const value = await callSessionTool("bash", args, { session: s });
						return mcp({ content: [], structuredContent: { blocker: blockerOf(value) }, isError: true });
					},
				},
				{
					name: "write",
					execute: () =>
						new WriteTool({ ...s, xdev: xdev(bash as unknown as AgentTool) }).execute("xd", {
							path: "xd://bash",
							content: JSON.stringify(args),
						}),
				},
			];
			for (const route of routes) {
				const record = await persistedResult(route.name, route.execute);
				expect({ route: route.name, ...decision(record) }).toEqual({
					route: route.name,
					...decision(directRecord),
				});
			}

			const { deliveries } = await runBlockerTurn({
				tools: [],
				responses: [],
				background: async (jobs, ownerId) => {
					const background = new BashTool({
						...s,
						asyncJobManager: jobs,
						getAgentId: () => ownerId,
						getSessionId: () => "metamorphic-background",
					});
					const started = await background.execute("background", { ...args, async: true });
					const id = started.details?.async?.jobId;
					if (!id) throw new Error("background job was not registered");
					await jobs.getJob(id)!.promise;
				},
			});
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.jobs).toHaveLength(1);
			expect(decision(deliveries[0]?.blocker)).toEqual(decision(directRecord));
			expect(deliveries[0]?.jobs?.[0]?.blocker).toEqual(deliveries[0]?.blocker);

			// A native MCP fault has its own tool scope unless the provider supplies a shared scope.
			const native = await persistedResult("mcp__gitlab_request", () =>
				mcp({ content: [{ type: "text", text: fixture.text }], isError: true }),
			);
			expect(decision(native)).toEqual({
				...expected,
				scope: fixture.scope === "ip:anonymous" ? fixture.scope : "tool:mcp__gitlab_request",
			});
		},
	);

	it.each([false, true])("keeps a nested bash blocker through in-process tab.run (outer throws: %s)", async failed => {
		freezeClock();
		const events: JsStatusEvent[] = [];
		let calls = 0;
		const s = session(
			tool(async () =>
				++calls === 1 ? faultResult() : { content: [{ type: "text", text: "HTTP 401" }], isError: true },
			),
		);
		const result = await browserRun(
			s,
			`await tool.bash({}); await tool.bash({}); ${failed ? 'throw new Error("after nested call");' : 'return "handled";'}`,
			events,
		).catch(error => error);
		if (failed) expect(result).toBeInstanceOf(Error);
		expect(calls).toBe(2);
		equivalent(blockerOf(result));
		equivalent(events.find(event => event.op === "browser")?.blocker);
	});

	it("inspects thrown metadata before the eval bridge serializes the error", async () => {
		freezeClock();
		const error = Object.assign(new Error("request rejected"), { response: { status: 429, headers } });
		const events: JsStatusEvent[] = [];
		await expect(
			callSessionTool(
				"bash",
				{},
				{
					session: session(
						tool(async () => {
							throw error;
						}),
					),
					emitStatus: event => events.push(event),
				},
			),
		).rejects.toBe(error);
		equivalent(events.at(-1)?.blocker);
	});

	it("records a silent prelude's blocker without needing an error flag or status hook", async () => {
		freezeClock();
		const s = session();
		const prelude: EvalPreludeDefinition = {
			name: "browser",
			documentation: "fixture",
			javascript: "",
			python: "",
			exports: [],
			approval: "read",
			invoke: async () => ({ content: [], details: { status: 429, headers } }),
		};
		s.getEvalPreludes = () => [prelude];
		const events: JsStatusEvent[] = [];
		const value = await callSessionTool(
			"__prelude__",
			{ name: "browser", parameters: {} },
			{
				session: s,
				emitStatus: event => events.push(event),
			},
		);
		equivalent(blockerOf(value));
		equivalent(events.find(event => event.op === "browser")?.blocker);
	});

	for (const failed of [false, true]) {
		it(`keeps computer supervisor IPC blocker when the outer run ${failed ? "throws" : "succeeds"}`, async () => {
			freezeClock();
			const s = session(
				tool(async () => {
					throw Object.assign(new Error("rejected"), { status: 429, headers });
				}),
			);
			const supervisor = new ComputerSupervisor(
				s,
				() => new ToolCallingWorker(failed),
				{ startMs: 1000, closeMs: 1000 },
				callSessionTool,
				{ read: () => 0, forget: () => {} },
			);
			const prelude = createComputerPrelude(s, () => supervisor);
			s.getEvalPreludes = () => [prelude];
			const events: JsStatusEvent[] = [];
			try {
				const promise = callSessionTool(
					"__prelude__",
					{ name: "computer", parameters: { action: "run", code: "await tool.bash({})", read_only: true } },
					{
						session: s,
						emitStatus: event => events.push(event),
					},
				);
				if (failed) await expect(promise).rejects.toThrow("worker failed");
				else equivalent(blockerOf(await promise));
				equivalent(events.find(event => event.op === "computer")?.blocker);
			} finally {
				await supervisor.close();
			}
		});
	}

	it("delivers a real asynchronous BashTool failure through delivery and WaitTool", async () => {
		freezeClock();
		const manager = new AsyncJobManager({});
		const s = {
			...session(),
			asyncJobManager: manager,
			getAgentId: () => "Main",
			getSessionId: () => "blocker-background-test",
			settings: Settings.isolated({ "launch.enabled": false }),
		};
		try {
			const started = await new BashTool(s).execute("background", {
				command:
					"printf '%s\\n' 'HTTP/2 429' 'ratelimit-name: unauthenticated_traffic_per_ip' 'retry-after: 1552' '' 'Too many requests'; exit 22",
				async: true,
			});
			const id = started.details?.async?.jobId;
			if (!id) throw new Error("BashTool did not register a background job");
			const job = manager.getJob(id)!;
			await job.promise;
			expect(job.status).toBe("failed");
			equivalent(job.latestDetails?.blocker);
			const delivered = buildAsyncResultBatchMessage([
				{ jobId: id, job, result: job.errorText!, durationMs: 0, epoch: 0 },
			]);
			equivalent(delivered?.details?.blocker);
			equivalent(delivered?.details?.jobs[0]?.blocker);
			expect(JSON.parse(JSON.stringify(delivered)).details.blocker).toEqual(direct());
			const waited = await new WaitTool(s).execute("wait", {});
			equivalent(waited.details?.blocker);
			equivalent(waited.details?.jobs?.[0]?.blocker);
			expect(snapshotJobs(s, [job])[0]?.blocker).toBeUndefined();
		} finally {
			await manager.dispose();
		}
	});

	it("recovers legacy finished job blockers from unwrapped result text", async () => {
		freezeClock();
		const manager = new AsyncJobManager({});
		const s = { ...session(), asyncJobManager: manager, getAgentId: () => "Main" };
		try {
			const id = manager.register(
				"task",
				"legacy",
				async () => {
					throw new Error(fault);
				},
				{ ownerId: "Main" },
			);
			const job = manager.getJob(id)!;
			await job.promise;
			equivalent(runEvalStatus({ item: { kind: "agent", id } }, { session: s }).details?.blocker);
			const delivered = buildAsyncResultBatchMessage([
				{ jobId: id, job, result: job.errorText!, durationMs: 0, epoch: 0 },
			]);
			equivalent(delivered?.details?.blocker);
			const waited = await new WaitTool({ ...s, settings: Settings.isolated({ "launch.enabled": false }) }).execute(
				"wait-legacy",
				{},
			);
			equivalent(waited.details?.blocker);
		} finally {
			await manager.dispose();
		}
	});

	it("classifies xdev caught errors using the canonical tool identity", async () => {
		const inner = tool(async () => {
			throw Object.assign(new Error("connection timeout"), { code: "ETIMEDOUT" });
		});
		const state = xdev(inner);
		state.tools.set("alias", inner);
		state.mountedNames.add("alias");
		const result = await dispatchXdevTool(state, "alias", "{}", "alias-call");
		expect(blockerOf(result.result)).toMatchObject({ kind: "timeout", scope: "tool:bash" });
	});

	it("preserves xdev caught-error inner details and exposes the blocker on write", async () => {
		freezeClock();
		const inner = tool(async () => {
			throw Object.assign(new Error("opaque failure"), { details: { marker: "retained", blocker: direct() } });
		});
		const state = xdev(inner);
		const dispatched = await dispatchXdevTool(state, "bash", "{}", "xd");
		expect(dispatched.xdev.inner).toMatchObject({ marker: "retained" });
		equivalent(blockerOf(dispatched.result));
		const result = await new WriteTool({ ...session(inner), xdev: state }).execute("write", {
			path: "xd://bash",
			content: "{}",
		});
		equivalent(blockerOf(result));
		expect(result.details?.xdev?.inner).toMatchObject({ marker: "retained", blocker: direct() });
	});

	it.each(["invalid", 42, ["not a record"]])("drops non-record xdev thrown details: %j", async details => {
		const inner = tool(async () => {
			throw Object.assign(new Error("opaque failure"), { details });
		});
		const dispatched = await dispatchXdevTool(xdev(inner), "bash", "{}", "xd");
		expect(dispatched.result.isError).toBe(true);
		expect(dispatched.result.details).toBeUndefined();
		expect(dispatched.xdev.inner).toBeUndefined();
	});

	it("sanitizes xdev thrown details after recognizing the original blocker", async () => {
		const details: Record<string, unknown> = {
			status: 429,
			headers: { ...headers, authorization: "test-xdev-auth" },
			buffer: Buffer.alloc(1024),
			request: { body: "test-request-body" },
		};
		details.self = details;
		const inner = tool(async () => {
			throw Object.assign(new Error("opaque failure"), { details });
		});
		const dispatched = await dispatchXdevTool(xdev(inner), "bash", "{}", "xd");
		equivalent(blockerOf(dispatched.result));
		expect(dispatched.result.details).toMatchObject({
			headers: { ...headers, authorization: "[redacted]" },
			buffer: { binaryBytes: 1024 },
			self: "[circular]",
		});
		expect(JSON.stringify(dispatched)).not.toContain("test-xdev-auth");
		expect(JSON.stringify(dispatched)).not.toContain("test-request-body");
		expect(dispatched.xdev.inner).toBe(dispatched.result.details);
	});

	it("inspects xdev result and thrown typed HTTP metadata before wrapping", async () => {
		freezeClock();
		for (const inner of [
			tool(),
			tool(async () => {
				throw Object.assign(new Error("rejected"), { status: 429, headers });
			}),
		]) {
			const result = await new WriteTool({ ...session(inner), xdev: xdev(inner) }).execute("write", {
				path: "xd://bash",
				content: "{}",
			});
			equivalent(blockerOf(result));
		}
	});

	it("extracts MCP response heads, structured HTTP metadata and envelopes before display prefixes", async () => {
		freezeClock();
		for (const result of [
			{ content: [{ type: "text" as const, text: fault }], isError: true },
			{ content: [], _meta: { status: 429, headers } },
			{ content: [], structuredContent: { response: { status: 429, headers } }, isError: true },
			{ content: [], structuredContent: { error: { code: 429, message: "Too many requests" }, headers } },
		])
			equivalent((await mcp(result)).details?.blocker);
		const quota = await mcp({
			content: [],
			structuredContent: { error: { type: "insufficient_quota" } },
			isError: true,
		});
		expect(quota.details?.blocker).toMatchObject({ kind: "quota" });
	});

	it("keeps MCP thrown HTTP metadata and does not treat JSON-RPC codes as HTTP", async () => {
		freezeClock();
		equivalent((await mcp(Object.assign(new Error("request rejected"), { status: 429, headers }))).details?.blocker);
		const http = new MCPTransportError({
			transport: "http",
			stage: "receive",
			failure: "http_status",
			message: "rejected",
			retryable: false,
			code: 429,
		});
		expect((await mcp(http)).details?.blocker).toMatchObject({ kind: "rate_limit", status: 429 });
		const rpc = new MCPTransportError({
			transport: "http",
			stage: "protocol",
			failure: "json_rpc",
			message: "domain code",
			retryable: false,
			code: 429,
		});
		expect((await mcp(rpc)).details?.blocker).toBeUndefined();
	});

	for (const status of ["completed", "failed", "cancelled"] as const) {
		it(`keeps ${status} agent/workpool handle blockers and emits them to eval`, async () => {
			freezeClock();
			const manager = new AsyncJobManager({});
			try {
				const id = manager.register(
					"task",
					"pool-batch",
					async ({ reportProgress }) => {
						await reportProgress("blocked", {
							evalResult: { text: "blocked", data: { value: 1 }, details: { blocker: direct() } },
						});
						return "blocked";
					},
					{ id: `pool-batch-${status}`, ownerId: "Main" },
				);
				const job = manager.getJob(id)!;
				await job.promise;
				job.status = status;
				const events: JsStatusEvent[] = [];
				const options = {
					session: { ...session(), asyncJobManager: manager, getAgentId: () => "Main" },
					emitStatus: (event: JsStatusEvent) => events.push(event),
				};
				const ref = { kind: "agent", id };
				equivalent(runEvalStatus({ item: ref }, options).details?.blocker);
				expect(events.filter(event => event.blocker)).toHaveLength(1);
				equivalent(events.find(event => event.blocker)?.blocker);
				const waited = await runEvalWait({ items: [ref] }, options);
				equivalent(waited.items[0]?.details?.blocker);
				expect(events.filter(event => event.blocker)).toHaveLength(2);
			} finally {
				await manager.dispose();
			}
		});
	}

	it("does not classify ordinary output, successful documents, or cancellation", async () => {
		for (const text of [
			"rate limit exceeded in a test case",
			"# Diagnostics\nHTTP/2 429\nretry-after: 1552\n\nfixture",
			'HTTP/2 200\ncontent-type: text/plain\n\n{"error":{"type":"rate_limit_error"}}',
		]) {
			const events: JsStatusEvent[] = [];
			const value = await callSessionTool(
				"bash",
				{},
				{
					session: session(tool(async () => ({ content: [{ type: "text", text }] }))),
					emitStatus: event => events.push(event),
				},
			);
			expect(value).toBe(text);
			expect(events.some(event => event.blocker)).toBe(false);
			expect((await mcp({ content: [{ type: "text", text }] })).details?.blocker).toBeUndefined();
		}
		const events: JsStatusEvent[] = [];
		await expect(
			callSessionTool(
				"bash",
				{},
				{
					session: session(
						tool(async () => {
							throw new DOMException("cancelled", "AbortError");
						}),
					),
					emitStatus: event => events.push(event),
				},
			),
		).rejects.toThrow("cancelled");
		expect(events.some(event => event.blocker)).toBe(false);
	});

	for (const exitCode of [0, 1]) {
		it(`aggregates the first inner blocker onto outer eval details with exit ${exitCode}`, async () => {
			freezeClock();
			vi.spyOn(jsBackend, "checkAvailability").mockResolvedValue({ ok: true });
			vi.spyOn(jsBackend, "execute").mockImplementation(async (_code, options) => {
				const events: JsStatusEvent[] = [];
				await callSessionTool(
					"bash",
					{},
					{
						session: options.session,
						emitStatus: event => {
							events.push(event);
							options.onStatus?.(event);
						},
					},
				);
				events.push({ op: "later", blocker: { ...direct(), kind: "quota" } });
				for (let i = 0; i < MAX_STATUS_EVENTS + 20; i++) events.push({ op: "read", path: String(i) });
				return {
					output: "handled",
					exitCode,
					cancelled: false,
					truncated: false,
					artifactId: undefined,
					totalLines: 1,
					totalBytes: 7,
					outputLines: 1,
					outputBytes: 7,
					displayOutputs: events.map(event => ({ type: "status" as const, event })),
				};
			});
			const updates: EvalToolDetails[] = [];
			const result = await new EvalTool(session()).execute(
				"eval",
				{ language: "js", code: "await tool.bash({})" },
				undefined,
				partial => {
					if (partial.details) updates.push(partial.details);
				},
			);
			equivalent(result.details?.blocker);
			// Upstream 7b87867e18 keeps status events on the cell only (no call-level copy).
			equivalent(result.details?.cells?.[0]?.statusEvents?.find(event => event.op === "run")?.blocker);
			equivalent(updates.find(update => update.blocker)?.blocker);
			expect(result.isError === true).toBe(exitCode !== 0);
		});
	}
});
