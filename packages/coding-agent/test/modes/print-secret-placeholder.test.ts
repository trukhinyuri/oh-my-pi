import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import { createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** A value only the `NAME=value` regex below treats as a secret. */
const VALUE = "file_271_fixture.txt";
const ANSWER = `TOKENFILE=${VALUE}`;
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

function assistantTexts(context: Context): string[] {
	return context.messages.flatMap(message =>
		message.role === "assistant" ? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])) : [],
	);
}

/**
 * A session whose secrets config redacts `TOKENFILE=<value>`, driven by a model
 * that answers with whatever stands for the value in the context it was sent:
 * the redaction placeholder, exactly as a real model echoes one.
 */
async function echoSession() {
	const root = TempDir.createSync("@print-secret-placeholder-");
	cleanups.push(() => root.removeSync());
	fs.writeFileSync(
		path.join(root.path(), "secrets.yml"),
		'- type: regex\n  content: "(?<=\\\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}"\n  friendlyName: EnvSecret\n',
	);
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const contexts: Context[] = [];
	const mock = createMockModel({
		handler: context => {
			contexts.push(structuredClone(context));
			const sent = JSON.stringify(context.messages);
			const placeholder = PLACEHOLDER.exec(sent)?.[0];
			return { content: [`TOKENFILE=${placeholder ?? "NO_PLACEHOLDER_IN_CONTEXT"}`] };
		},
	});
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
	session.agent.streamFn = mock.stream;
	return { session, contexts };
}

function captureStdout(): string[] {
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, callback?: (error?: Error) => void) => {
		stdout.push(String(chunk));
		callback?.();
		return true;
	}) as never);
	vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
	return stdout;
}

describe("answers that echo a redaction placeholder", () => {
	test("text print mode prints the real value, and the provider still receives the placeholder", async () => {
		const { session, contexts } = await echoSession();
		const stdout = captureStdout();

		const exitCode = await runPrintMode(session, {
			mode: "text",
			messages: [`Reply with exactly: ${ANSWER}`, "Repeat your previous reply."],
		});

		expect(exitCode).toBe(0);
		const printed = stdout.join("");
		expect(printed).toContain(ANSWER);
		expect(printed).not.toMatch(PLACEHOLDER);

		// The model only ever saw the placeholder: in the user's request, and in its
		// own first answer replayed with the second request.
		expect(contexts.length).toBe(2);
		expect(JSON.stringify(contexts)).not.toContain(VALUE);
		const replayed = assistantTexts(contexts[1]!);
		expect(replayed.length).toBe(1);
		expect(replayed[0]).toMatch(PLACEHOLDER);
	});

	test("json print mode carries the real value in every final message event", async () => {
		const { session } = await echoSession();
		const stdout = captureStdout();

		const exitCode = await runPrintMode(session, { mode: "json", messages: [`Reply with exactly: ${ANSWER}`] });

		expect(exitCode).toBe(0);
		const events = stdout
			.join("")
			.split("\n")
			.filter(line => line.trim().length > 0)
			.map(line => JSON.parse(line) as { type: string; message?: AssistantMessage; messages?: AssistantMessage[] });
		const answers: Record<string, string[]> = {};
		const textOf = (message: AssistantMessage | undefined): string[] =>
			message?.role === "assistant" && Array.isArray(message.content)
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [];
		for (const event of events) {
			if (event.type === "message_end" || event.type === "turn_end") {
				(answers[event.type] ??= []).push(...textOf(event.message));
			} else if (event.type === "agent_end") {
				(answers[event.type] ??= []).push(...(event.messages ?? []).flatMap(textOf));
			}
		}
		expect(answers).toEqual({ message_end: [ANSWER], turn_end: [ANSWER], agent_end: [ANSWER] });
	});

	test("what a parent or RPC client reads back from the session is the real value", async () => {
		const { session } = await echoSession();

		await session.prompt(`Reply with exactly: ${ANSWER}`);
		await session.waitForIdle();

		// `yield` (useLastTurn), `get_last_assistant_text` and `/copy`.
		expect(session.getLastAssistantText()).toBe(ANSWER);
		// The task executor's salvage/terminal read and print mode.
		const last = session.getLastAssistantMessage();
		expect(last?.content.flatMap(block => (block.type === "text" ? [block.text] : []))).toEqual([ANSWER]);
		// `get_messages`, `agent://`, `history://`.
		const stateTexts = session.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);
		expect(stateTexts).toEqual([ANSWER]);
		// The persisted transcript another process (export, a parent agent) reads.
		const persisted = session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []))
			.flatMap(message => message.content.flatMap(block => (block.type === "text" ? [block.text] : [])));
		expect(persisted).toEqual([ANSWER]);
	});
});
