// A reply that echoes a redaction placeholder, streamed in small deltas. ACP
// clients, RPC/JSON stream readers and the TUI build what the user sees from
// the stream, so what they are shown must add up to the restored text — while
// the session's own event stream keeps the placeholder.
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Context, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { mapAgentSessionEventToAcpSessionUpdates } from "../../src/modes/acp/acp-event-mapper";
import { runPrintMode } from "../../src/modes/print-mode";
import { createAgentSession } from "../../src/sdk";
import type { AgentSessionEvent } from "../../src/session/agent-session";
import { UserFacingEvents } from "../../src/session/user-facing-events";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const VALUE = "file_271_fixture.txt";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;
/** Any piece of a token: an opening `$$` followed by token characters. */
const TOKEN_PIECE = /\$\$[A-Z0-9_]/;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	delete process.env.OMP_PRINT_RESTORE_SECRETS;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

/**
 * A session that redacts `TOKENFILE=<value>`. Its model answers `reply(token)`
 * with the placeholder it was sent, delivered in `size`-character deltas.
 */
async function streamingSession(reply: (token: string) => string, size: number) {
	const root = TempDir.createSync("@stream-secret-placeholder-");
	cleanups.push(() => root.removeSync());
	fs.writeFileSync(
		path.join(root.path(), "secrets.yml"),
		'- type: regex\n  content: "(?<=\\\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}"\n  friendlyName: EnvSecret\n',
	);
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["unused"] }) });
	const { session } = await createAgentSession({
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
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		bindProcessState: false,
		toolNames: [],
	});
	cleanups.push(() => session.dispose());
	const sent: string[] = [];
	session.agent.streamFn = (_model, context: Context) => {
		const stream = new AssistantMessageEventStream();
		const outbound = JSON.stringify(context.messages);
		sent.push(outbound);
		const text = reply(PLACEHOLDER.exec(outbound)?.[0] ?? "NO_PLACEHOLDER_IN_CONTEXT");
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
			for (let at = 0; at < text.length; at += size) {
				const delta = text.slice(at, at + size);
				block.text += delta;
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
			}
			stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial });
			stream.push({ type: "done", reason: "stop", message: partial });
		});
		return stream;
	};
	return { session, sent };
}

function textOf(message: unknown): string {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return content.flatMap(block => (block.type === "text" ? [block.text as string] : [])).join("");
}

/**
 * `bus` is what every subscriber of the session receives; `events` is what a
 * user-facing consumer (JSON writer, RPC output, ACP mapper, terminal) shows,
 * through its own {@link UserFacingEvents}.
 */
async function runAndCollect(reply: (token: string) => string, size: number) {
	const { session, sent } = await streamingSession(reply, size);
	const bus: AgentSessionEvent[] = [];
	const events: AgentSessionEvent[] = [];
	const userEvents = new UserFacingEvents(session);
	session.subscribe(event => {
		bus.push(event);
		userEvents.deliver(event, shown => events.push(shown));
	});
	await session.prompt(`Reply with exactly: TOKENFILE=${VALUE}`);
	await session.waitForIdle();
	return { session, sent, events, bus };
}

function streamedDeltas(events: AgentSessionEvent[]): string[] {
	return events.flatMap(event =>
		event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
			? [event.assistantMessageEvent.delta]
			: [],
	);
}

describe("streamed replies that echo a redaction placeholder", () => {
	for (const size of [1, 2, 3, 7, 64]) {
		test(`text deltas of ${size} characters add up to the restored reply`, async () => {
			const answer = `TOKENFILE=${VALUE} is the file.`;
			const { events, sent, bus } = await runAndCollect(token => `TOKENFILE=${token} is the file.`, size);

			// The session's own stream is untouched: its deltas spell the placeholder.
			expect(streamedDeltas(bus).join("")).toMatch(PLACEHOLDER);
			expect(streamedDeltas(bus).join("")).not.toContain(VALUE);

			// The provider was sent the placeholder, never the value.
			expect(sent.join("")).not.toContain(VALUE);
			expect(sent.join("")).toMatch(PLACEHOLDER);

			const deltas = streamedDeltas(events);
			expect(deltas.join("")).toBe(answer);
			for (const delta of deltas) expect(delta).not.toMatch(TOKEN_PIECE);

			// What a renderer of the partial message shows never holds part of a token,
			// and ends as the restored reply.
			const partials = events.flatMap(event =>
				event.type === "message_update" && event.message.role === "assistant" ? [textOf(event.message)] : [],
			);
			for (const partial of partials) {
				expect(partial).not.toMatch(TOKEN_PIECE);
				expect(answer.startsWith(partial)).toBe(true);
			}
			expect(partials.at(-1)).toBe(answer);

			const ends = events.flatMap(event =>
				event.type === "message_update" && event.assistantMessageEvent.type === "text_end"
					? [event.assistantMessageEvent.content]
					: [],
			);
			expect(ends).toEqual([answer]);
			const final = events.flatMap(event =>
				event.type === "message_end" && event.message.role === "assistant" ? [textOf(event.message)] : [],
			);
			expect(final).toEqual([answer]);
		});
	}

	test("ACP session/update chunks concatenate to the restored reply", async () => {
		const answer = `TOKENFILE=${VALUE} is the file.`;
		const { events } = await runAndCollect(token => `TOKENFILE=${token} is the file.`, 3);
		const progress = { textEmitted: false, thoughtEmitted: false };
		const chunks = events
			.flatMap(event =>
				mapAgentSessionEventToAcpSessionUpdates(event, "session-1", {
					getMessageId: () => "message-1",
					getMessageProgress: () => progress,
				}),
			)
			.flatMap(notification =>
				notification.update.sessionUpdate === "agent_message_chunk" && notification.update.content.type === "text"
					? [notification.update.content.text]
					: [],
			);
		expect(chunks.length).toBeGreaterThan(3);
		expect(chunks.join("")).toBe(answer);
	});

	test("the JSON print-mode stream adds up to the restored reply", async () => {
		// Captured stdout is not a terminal: ask for restored output the way a script would.
		process.env.OMP_PRINT_RESTORE_SECRETS = "1";
		const answer = `TOKENFILE=${VALUE} is the file.`;
		const { session } = await streamingSession(token => `TOKENFILE=${token} is the file.`, 3);
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, callback?: (error?: Error) => void) => {
			stdout.push(String(chunk));
			callback?.();
			return true;
		}) as never);
		vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);

		const exitCode = await runPrintMode(session, {
			mode: "json",
			messages: [`Reply with exactly: TOKENFILE=${VALUE}`],
		});

		expect(exitCode).toBe(0);
		const frames = stdout
			.join("")
			.split("\n")
			.filter(line => line.trim().length > 0)
			.map(line => JSON.parse(line) as { type: string; assistantMessageEvent?: { type: string; delta?: string } });
		const deltas = frames.flatMap(frame =>
			frame.type === "message_update" && frame.assistantMessageEvent?.type === "text_delta"
				? [frame.assistantMessageEvent.delta ?? ""]
				: [],
		);
		expect(deltas.join("")).toBe(answer);
		expect(stdout.join("")).not.toMatch(TOKEN_PIECE);
	});

	test("literal `$$` and `$` in a reply are neither swallowed nor held past the end of the block", async () => {
		const answer = "Shell: echo $$ prints the pid; LaTeX: $$E = mc^2$$";
		const { events } = await runAndCollect(() => answer, 2);
		const deltas = streamedDeltas(events);
		expect(deltas.join("")).toBe(answer);
		// The closing `$$` is the last thing in the block: it arrives as a delta
		// before `text_end`, not only in the finished message.
		const kinds = events.flatMap(event =>
			event.type === "message_update" ? [event.assistantMessageEvent.type] : [],
		);
		expect(kinds.lastIndexOf("text_delta")).toBeLessThan(kinds.indexOf("text_end"));
		const beforeEnd = events
			.slice(
				0,
				events.findIndex(
					event => event.type === "message_update" && event.assistantMessageEvent.type === "text_end",
				),
			)
			.flatMap(event =>
				event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
					? [event.assistantMessageEvent.delta]
					: [],
			);
		expect(beforeEnd.join("")).toBe(answer);
	});
});
