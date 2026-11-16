// A model echoes the redaction placeholder it was shown. The user must read the
// real value; nothing that is stored or sent to a model may hold it.
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { extractMessages } from "../../src/hindsight/transcript";
import { runPrintMode, shouldRestorePrintOutput } from "../../src/modes/print-mode";
import { createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** A value only the `NAME=value` regex below treats as a secret. */
const VALUE = "file_271_fixture.txt";
const ANSWER = `TOKENFILE=${VALUE}`;
/** Matches the built-in BearerToken pattern only after its `Bearer ` introducer. */
const BEARER = "abcdefghij0123456789xyzQRS";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;
const USER_REGEX = '- type: regex\n  content: "(?<=\\\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}"\n  friendlyName: EnvSecret\n';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	delete process.env.OMP_PRINT_RESTORE_SECRETS;
	delete process.env.OMP_RPC_KEEP_PLACEHOLDERS;
});

/** The tests' stdout is captured, not a terminal: ask for restored output the way a script would. */
function readAsPerson(): void {
	process.env.OMP_PRINT_RESTORE_SECRETS = "1";
}

function assistantTexts(messages: readonly unknown[]): string[] {
	return messages.flatMap(message => {
		const { role, content } = message as { role?: string; content?: unknown };
		if (role !== "assistant" || !Array.isArray(content)) return [];
		return content.flatMap(block => (block.type === "text" ? [block.text as string] : []));
	});
}

/**
 * A session whose model answers `reply(placeholder)` with whatever stands for
 * the secret in the context it was sent: the redaction placeholder, exactly as
 * a real model echoes one. `secretsYml` adds a user pattern to the built-in ones.
 */
async function echoSession(reply: (placeholder: string) => string, secretsYml?: string) {
	const root = TempDir.createSync("@print-secret-placeholder-");
	cleanups.push(() => root.removeSync());
	if (secretsYml) fs.writeFileSync(path.join(root.path(), "secrets.yml"), secretsYml);
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const contexts: Context[] = [];
	const mock = createMockModel({
		handler: context => {
			contexts.push(structuredClone(context));
			const sent = JSON.stringify(context.messages);
			return { content: [reply(PLACEHOLDER.exec(sent)?.[0] ?? "NO_PLACEHOLDER_IN_CONTEXT")] };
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

function persistedAssistantTexts(session: { sessionManager: SessionManager }): string[] {
	return assistantTexts(
		session.sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
	);
}

describe("answers that echo a redaction placeholder", () => {
	test("print mode shows the real value; the session file and the next request hold only the placeholder", async () => {
		readAsPerson();
		const { session, contexts } = await echoSession(token => `TOKENFILE=${token}`, USER_REGEX);
		const stdout = captureStdout();
		// Print mode disposes the session when it returns: read the store as each run settles.
		let stored: string[] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") stored = persistedAssistantTexts(session);
		});

		const exitCode = await runPrintMode(session, {
			mode: "text",
			messages: [`Reply with exactly: ${ANSWER}`, "Repeat your previous reply."],
		});

		expect(exitCode).toBe(0);
		const printed = stdout.join("");
		expect(printed).toContain(ANSWER);
		expect(printed).not.toMatch(PLACEHOLDER);

		// Stored: the provider-authored form, never the value.
		expect(stored.length).toBe(2);
		for (const text of stored) {
			expect(text).toMatch(PLACEHOLDER);
			expect(text).not.toContain(VALUE);
		}
		// Sent: the model saw the placeholder in the request and in its own replayed answer.
		expect(contexts.length).toBe(2);
		expect(JSON.stringify(contexts)).not.toContain(VALUE);
		const replayed = assistantTexts(contexts[1]!.messages);
		expect(replayed.length).toBe(1);
		expect(replayed[0]).toMatch(PLACEHOLDER);
	});

	test("json print mode carries the real value in every final message event", async () => {
		readAsPerson();
		const { session } = await echoSession(token => `TOKENFILE=${token}`, USER_REGEX);
		const stdout = captureStdout();
		let stored: string[] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") stored = persistedAssistantTexts(session);
		});

		const exitCode = await runPrintMode(session, { mode: "json", messages: [`Reply with exactly: ${ANSWER}`] });

		expect(exitCode).toBe(0);
		const events = stdout
			.join("")
			.split("\n")
			.filter(line => line.trim().length > 0)
			.map(line => JSON.parse(line) as { type: string; message?: AssistantMessage; messages?: AssistantMessage[] });
		const answers: Record<string, string[]> = {};
		for (const event of events) {
			if (event.type === "message_end" || event.type === "turn_end") {
				(answers[event.type] ??= []).push(...assistantTexts(event.message ? [event.message] : []));
			} else if (event.type === "agent_end") {
				(answers[event.type] ??= []).push(...assistantTexts(event.messages ?? []));
			}
		}
		expect(answers).toEqual({ message_end: [ANSWER], turn_end: [ANSWER], agent_end: [ANSWER] });
		// The events were copies: the session kept its own.
		expect(stored.length).toBe(1);
		expect(stored[0]).toMatch(PLACEHOLDER);
		expect(stored[0]).not.toContain(VALUE);
	});

	test("the session's own copy keeps the placeholder; user-facing reads restore copies", async () => {
		const { session } = await echoSession(token => `TOKENFILE=${token}`, USER_REGEX);

		await session.prompt(`Reply with exactly: ${ANSWER}`);
		await session.waitForIdle();

		// What a parent agent, a yield report, `agent://` and memory retention read.
		const own = session.getLastAssistantText() ?? "";
		expect(own).toMatch(PLACEHOLDER);
		expect(own).not.toContain(VALUE);
		expect(assistantTexts(session.messages).join("")).not.toContain(VALUE);
		expect(persistedAssistantTexts(session).join("")).not.toContain(VALUE);
		const retained = extractMessages(session.sessionManager).filter(message => message.role === "assistant");
		expect(retained.length).toBe(1);
		expect(retained[0]!.content).toMatch(PLACEHOLDER);
		expect(retained[0]!.content).not.toContain(VALUE);

		// What RPC `get_last_assistant_text` / `get_messages` and `/copy` hand to a user.
		expect(session.restoreForUser(own)).toBe(ANSWER);
		expect(assistantTexts(session.restoreMessagesForUser(session.messages))).toEqual([ANSWER]);
		const entries = session.restoreEntriesForUser(session.sessionManager.getBranch());
		expect(assistantTexts(entries.flatMap(entry => (entry.type === "message" ? [entry.message] : [])))).toEqual([
			ANSWER,
		]);
		// Restoring made copies only.
		expect(assistantTexts(session.messages).join("")).not.toContain(VALUE);
		expect(persistedAssistantTexts(session).join("")).not.toContain(VALUE);
	});

	test("an answer that names a token without its introducer never sends the raw token again", async () => {
		// Built-in BearerToken: the value is a secret only after `Bearer `.
		const { session, contexts } = await echoSession(token => `The token is ${token}.`);
		const stdout = captureStdout();

		await session.prompt(`curl -H 'Authorization: Bearer ${BEARER}' https://example.invalid -- which token is used?`);
		await session.waitForIdle();
		await session.prompt("Repeat your previous reply.");
		await session.waitForIdle();

		expect(contexts.length).toBe(2);
		expect(JSON.stringify(contexts[0]!.messages)).not.toContain(BEARER);
		expect(JSON.stringify(contexts[1]!.messages)).not.toContain(BEARER);
		expect(assistantTexts(contexts[1]!.messages)[0]).toMatch(PLACEHOLDER);
		expect(persistedAssistantTexts(session).join("")).not.toContain(BEARER);

		// A display rebuild (compaction, model switch) puts restored text into live
		// state. The next request must still carry no raw token.
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		expect(assistantTexts(session.messages).join("")).toContain(BEARER);
		await session.prompt("And once more.");
		await session.waitForIdle();

		expect(contexts.length).toBe(3);
		expect(JSON.stringify(contexts[2]!.messages)).not.toContain(BEARER);
		expect(assistantTexts(contexts[2]!.messages).length).toBe(2);
		for (const text of assistantTexts(contexts[2]!.messages)) expect(text).toMatch(PLACEHOLDER);
		expect(stdout.join("")).not.toContain(BEARER);
		// The user still reads the token where they ask for it.
		expect(session.restoreForUser(session.getLastAssistantText() ?? "")).toContain(BEARER);
	});
	test("piped print output keeps the placeholder unless the caller asks for values", async () => {
		// An unattended job appending `omp -p` output to a log must not store a restored secret.
		const { session } = await echoSession(token => `TOKENFILE=${token}`, USER_REGEX);
		const stdout = captureStdout();
		const exitCode = await runPrintMode(session, { mode: "text", messages: [`Reply with exactly: ${ANSWER}`] });
		expect(exitCode).toBe(0);
		const printed = stdout.join("");
		expect(printed).toMatch(PLACEHOLDER);
		expect(printed).not.toContain(ANSWER);
	});

	test("the restore decision: terminal or explicit request, never under the keep-placeholders flag", () => {
		expect(shouldRestorePrintOutput(false)).toBe(false);
		expect(shouldRestorePrintOutput(true)).toBe(true);
		process.env.OMP_PRINT_RESTORE_SECRETS = "1";
		expect(shouldRestorePrintOutput(false)).toBe(true);
		process.env.OMP_RPC_KEEP_PLACEHOLDERS = "1";
		expect(shouldRestorePrintOutput(true)).toBe(false);
		expect(shouldRestorePrintOutput(false)).toBe(false);
	});
});
