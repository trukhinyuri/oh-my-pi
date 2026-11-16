// The session's event bus is not a user-facing edge. Extensions, the task
// executor and the live controller subscribe to it and store what they read or
// hand it to another model, so its events keep redaction placeholders. Only a
// consumer that writes to a person restores values, in its own copies.
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Context, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ExtensionFactory } from "../src/extensibility/extensions";
import type { LoadExtensionsResult } from "../src/extensibility/extensions/types";
import { RpcSessionEventForwarder } from "../src/modes/rpc/rpc-session-events";
import type { CreateAgentSessionResult } from "../src/sdk";
import * as sdkModule from "../src/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { UserFacingEvents } from "../src/session/user-facing-events";
import { runSubprocess } from "../src/task/executor";
import type { AgentDefinition } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createSessionDefaults } from "./helpers/session-defaults";

const VALUE = "file_271_fixture.txt";
const ANSWER = `TOKENFILE=${VALUE} is the file.`;
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

/**
 * A session that redacts `TOKENFILE=<value>`; its model echoes the placeholder
 * it was sent, three characters at a time.
 */
async function echoSession(extensions: ExtensionFactory[] = []) {
	const root = TempDir.createSync("@secret-event-bus-");
	cleanups.push(() => root.removeSync());
	fs.writeFileSync(
		path.join(root.path(), "secrets.yml"),
		'- type: regex\n  content: "(?<=\\\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}"\n  friendlyName: EnvSecret\n',
	);
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["unused"] }) });
	const { session } = await sdkModule.createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry: new ModelRegistry(auth),
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"secrets.enabled": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		preloadedCustomToolPaths: [],
		extensions,
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		bindProcessState: false,
		toolNames: [],
	});
	cleanups.push(() => session.dispose());
	session.agent.streamFn = (_model, context: Context) => {
		const stream = new AssistantMessageEventStream();
		const token = PLACEHOLDER.exec(JSON.stringify(context.messages))?.[0] ?? "NO_PLACEHOLDER_IN_CONTEXT";
		const text = `TOKENFILE=${token} is the file.`;
		const block: TextContent = { type: "text", text: "" };
		const partial: AssistantMessage = {
			role: "assistant",
			content: [block],
			api: mock.api,
			provider: mock.provider,
			model: mock.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial });
			stream.push({ type: "text_start", contentIndex: 0, partial });
			for (let at = 0; at < text.length; at += 3) {
				const delta = text.slice(at, at + 3);
				block.text += delta;
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
			}
			stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial });
			stream.push({ type: "done", reason: "stop", message: partial });
		});
		return stream;
	};
	return session;
}

/** Text of every assistant message an event carries. */
function assistantText(event: unknown): string {
	const { message, messages } = event as { message?: unknown; messages?: unknown[] };
	const carried = [...(message === undefined ? [] : [message]), ...(messages ?? [])];
	return carried
		.flatMap(item => {
			const { role, content } = item as { role?: string; content?: unknown };
			if (role !== "assistant" || !Array.isArray(content)) return [];
			return content.flatMap(part => (part.type === "text" ? [part.text as string] : []));
		})
		.join("");
}

async function runOnce(session: AgentSession): Promise<AgentSessionEvent[]> {
	const bus: AgentSessionEvent[] = [];
	session.subscribe(event => {
		bus.push(event);
	});
	await session.prompt(`Reply with exactly: TOKENFILE=${VALUE}`);
	await session.waitForIdle();
	return bus;
}

function ofType<T extends AgentSessionEvent["type"]>(
	events: AgentSessionEvent[],
	type: T,
): Extract<AgentSessionEvent, { type: T }>[] {
	return events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
}

describe("the session event bus keeps redaction placeholders", () => {
	test("a subscribed listener reads placeholders in message_start, message_update, turn_end and agent_end", async () => {
		const bus = await runOnce(await echoSession());

		for (const type of ["message_start", "message_update", "turn_end", "agent_end"] as const) {
			const texts = ofType(bus, type)
				.map(assistantText)
				.filter(text => text.length > 0);
			expect(texts.length).toBeGreaterThan(0);
			for (const text of texts) expect(text).not.toContain(VALUE);
			expect(texts.at(-1)).toMatch(PLACEHOLDER);
		}
		const deltas = ofType(bus, "message_update").flatMap(event =>
			event.assistantMessageEvent.type === "text_delta" ? [event.assistantMessageEvent.delta] : [],
		);
		expect(deltas.join("")).toMatch(PLACEHOLDER);
		expect(deltas.join("")).not.toContain(VALUE);
		// Nothing but the display copy of the finished message holds the value.
		for (const event of bus) {
			if (event.type === "message_end") continue;
			expect(assistantText(event)).not.toContain(VALUE);
		}
	});

	test("an extension reads placeholders in message_start, turn_end and agent_end", async () => {
		const seen: Record<string, string[]> = { message_start: [], turn_end: [], agent_end: [] };
		const session = await echoSession([
			pi => {
				pi.on("message_start", event => {
					seen.message_start!.push(assistantText(event));
				});
				pi.on("turn_end", event => {
					seen.turn_end!.push(assistantText(event));
				});
				pi.on("agent_end", event => {
					seen.agent_end!.push(assistantText(event));
				});
			},
		]);

		await runOnce(session);

		for (const [type, texts] of Object.entries(seen)) {
			const carried = texts.filter(text => text.length > 0);
			expect([type, carried.length > 0]).toEqual([type, true]);
			for (const text of carried) {
				expect(text).toMatch(PLACEHOLDER);
				expect(text).not.toContain(VALUE);
			}
		}
	});

	test("the task executor hands a parent the placeholder for a result read from agent_end", async () => {
		// What a subagent's bus really emits, replayed to the executor's listener.
		const bus = await runOnce(await echoSession());
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		let prompts = 0;
		const subagent = {
			...createSessionDefaults(),
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["read", "yield"],
			getEnabledToolNames: () => ["read", "yield"],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {
					listeners.splice(listeners.indexOf(listener), 1);
				};
			},
			prompt: async (_text: string, _options?: PromptOptions) => {
				// The reply arrives once; reminders to yield get no further output.
				if (prompts++ === 0) for (const event of bus) for (const listener of listeners.slice()) listener(event);
				return true;
			},
		} as unknown as AgentSession;
		const created: CreateAgentSessionResult = {
			session: subagent,
			extensionsResult: { extensions: [], errors: [], runtime: {} as unknown } as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		};
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(created);
		const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

		const result = await runSubprocess({
			cwd: "/tmp",
			agent,
			task: "name the token file",
			index: 0,
			id: "subagent-secret-result",
			settings: Settings.isolated(),
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
		});

		expect(result.output).toMatch(PLACEHOLDER);
		expect(JSON.stringify(result)).not.toContain(VALUE);
	});

	test("what leaves the process toward a user carries the value: RPC frames, unless the client keeps placeholders", async () => {
		const session = await echoSession();
		const shown: unknown[] = [];
		const kept: unknown[] = [];
		const toUser = new RpcSessionEventForwarder(frame => shown.push(frame));
		const toRelay = new RpcSessionEventForwarder(frame => kept.push(frame));
		const userEvents = new UserFacingEvents(session);
		session.subscribe(event => {
			userEvents.deliver(event, restored => toUser.forward(restored));
			toRelay.forward(event);
		});

		await session.prompt(`Reply with exactly: TOKENFILE=${VALUE}`);
		await session.waitForIdle();

		const frames = (list: unknown[], type: string) =>
			list.filter(frame => (frame as { type: string }).type === type).map(assistantText);
		const deltas = (list: unknown[]) =>
			list
				.flatMap(frame => {
					const update = (frame as { assistantMessageEvent?: { type: string; delta?: string } })
						.assistantMessageEvent;
					return update?.type === "text_delta" ? [update.delta ?? ""] : [];
				})
				.join("");
		expect(deltas(shown)).toBe(ANSWER);
		expect(frames(shown, "turn_end")).toEqual([ANSWER]);
		expect(frames(shown, "agent_end").at(-1)).toBe(ANSWER);
		expect(frames(shown, "message_end").at(-1)).toBe(ANSWER);
		for (const text of frames(shown, "message_start")) expect(text).not.toMatch(PLACEHOLDER);

		// `OMP_RPC_KEEP_PLACEHOLDERS`: the stream a relaying client reads.
		expect(deltas(kept)).toMatch(PLACEHOLDER);
		expect(deltas(kept)).not.toContain(VALUE);
		expect(frames(kept, "turn_end").join("")).not.toContain(VALUE);
		expect(frames(kept, "agent_end").join("")).not.toContain(VALUE);
	});
});
