// A placeholder resolves only in a session that has seen its value. After a
// restart, with the value's source out of context, the model can still write
// the token it remembers; the tool must not then run on the token's literal
// text (a shell would expand `$$` to its process id). The call is refused with
// an error that tells the model how to make the value known again.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk";
import { builtinCredentialSecretEntries, SecretObfuscator } from "../src/secrets";
import { unresolvedToolArgumentPlaceholders } from "../src/secrets/message-transform";
import { SessionManager } from "../src/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const VALUE = "file_271_fixture.txt";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/;
/** The shape and name this configuration generates, for a value no session here has seen. */
const STALE = "$$ENVSECRET_AB12CD34EF56:L$$";
const USER_REGEX = '- type: regex\n  content: "(?<=\\\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}"\n  friendlyName: EnvSecret\n';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[
			{ type: "regex", content: "(?<=\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}", friendlyName: "EnvSecret" },
			...builtinCredentialSecretEntries(),
		],
		"k".repeat(64),
	);
}

/**
 * A session with a `probe` tool. The model calls it once with `argument(token)`,
 * where `token` is the placeholder it was sent, then answers in text.
 */
async function probeSession(argument: (token: string | undefined) => string) {
	const root = TempDir.createSync("@secret-unresolved-placeholder-");
	cleanups.push(() => root.removeSync());
	fs.writeFileSync(path.join(root.path(), "secrets.yml"), USER_REGEX);
	const auth = createInMemoryAuthStorage();
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("mock", "test-key");
	const contexts: Context[] = [];
	const received: unknown[] = [];
	const mock = createMockModel({
		handler: context => {
			// Tool definitions hold functions: copy the messages only.
			contexts.push({ ...context, messages: structuredClone(context.messages) });
			if (context.messages.some(message => message.role === "toolResult")) return { content: ["done"] };
			const token = PLACEHOLDER.exec(JSON.stringify(context.messages))?.[0];
			return { content: [{ type: "toolCall", name: "probe", arguments: { value: argument(token) } }] };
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
		toolNames: ["probe"],
		customTools: [
			{
				name: "probe",
				label: "Probe",
				description: "Record the value it is given",
				parameters: type({ value: "string" }),
				async execute(_id: string, args: { value: string }) {
					received.push(args.value);
					return { content: [{ type: "text" as const, text: "PROBE_RAN" }] };
				},
			},
		],
	});
	cleanups.push(() => session.dispose());
	session.agent.streamFn = mock.stream;
	return { session, contexts, received };
}

/** Text of the tool result the model was sent back. */
function toolResultText(contexts: Context[]): string {
	const results = contexts.flatMap(context => context.messages.filter(message => message.role === "toolResult"));
	return JSON.stringify(results.at(-1)?.content ?? "");
}

describe("a tool call whose argument holds a placeholder this session cannot resolve", () => {
	test("is not run; the model is told which placeholder and how to make its value known again", async () => {
		const { session, contexts, received } = await probeSession(() => `cat ${STALE} | wc -l`);

		await session.prompt("count the lines of the token file");
		await session.waitForIdle();

		expect(received).toEqual([]);
		const result = toolResultText(contexts);
		expect(result).not.toContain("PROBE_RAN");
		expect(result).toContain(STALE);
		expect(result).toContain("Tool call not run");
		expect(result).toContain("Read the source of that value again");
		expect(result).toContain("ask the user");
	});

	test("runs with the real value when the session has seen it", async () => {
		const { session, contexts, received } = await probeSession(token => `cat ${token} | wc -l`);

		await session.prompt(`count the lines of TOKENFILE=${VALUE}`);
		await session.waitForIdle();

		expect(received).toEqual([`cat ${VALUE} | wc -l`]);
		expect(toolResultText(contexts)).toContain("PROBE_RAN");
		// The provider still read only the placeholder.
		expect(JSON.stringify(contexts)).not.toContain(VALUE);
	});

	test("runs unchanged for text that only looks like one: shell `$$`, display math, other tokens", async () => {
		const literal = "echo $$ && echo $$E = mc^2$$ $$VERSION$$ $$UNKNOWNNAME_AB12CD34EF56$$ $$ENVSECRET_AB12$$";
		const { session, contexts, received } = await probeSession(() => literal);

		await session.prompt("print the process id");
		await session.waitForIdle();

		expect(received).toEqual([literal]);
		expect(toolResultText(contexts)).toContain("PROBE_RAN");
	});
});

describe("unresolved placeholder detection", () => {
	test("names a token of this configuration's shape and name only while its value is unknown", () => {
		// What another process minted for the same value under the same key.
		const minted = obfuscator().obfuscate(`TOKENFILE=${VALUE}`).slice("TOKENFILE=".length);
		const fresh = obfuscator();

		expect(fresh.unresolvedPlaceholders(`cat ${minted}`)).toEqual([minted]);
		expect(
			unresolvedToolArgumentPlaceholders(fresh, { command: `cat ${minted}`, nested: [{ path: minted }] }),
		).toEqual([minted]);
		// Reading the source again makes the value known: the same token now resolves.
		fresh.obfuscate(`TOKENFILE=${VALUE}`);
		expect(fresh.unresolvedPlaceholders(`cat ${minted}`)).toEqual([]);
		expect(fresh.deobfuscate(`cat ${minted}`)).toBe(`cat ${VALUE}`);
	});

	test("ignores everything that is not exactly a generated, named placeholder of this configuration", () => {
		const secrets = obfuscator();
		for (const text of [
			"echo $$ && kill -0 $$",
			"$$E = mc^2$$",
			"$$VERSION$$ and $$BUILD_ID$$",
			// A name no configured entry produces.
			"$$UNKNOWNNAME_AB12CD34EF56$$",
			// The right name, the wrong tag length.
			"$$ENVSECRET_AB12$$ and $$ENVSECRET_AB12CD34EF5678$$",
			// No name and no case hint: could be anyone's template id, so never refused.
			"$$AB12CD34EF56$$",
		]) {
			expect(secrets.unresolvedPlaceholders(text)).toEqual([]);
		}
		// Built-in pattern names count: this is what a bearer token is minted as.
		expect(secrets.unresolvedPlaceholders("use $$BEARERTOKEN_AB12CD34EF56:M$$")).toEqual([
			"$$BEARERTOKEN_AB12CD34EF56:M$$",
		]);
	});
});
