// A regex finds its secret only in the context it was written for: after a
// `Bearer ` introducer, behind a lookbehind, at a word boundary. Once the value
// is minted it is a secret wherever it stands — in restored display text, in
// the output of a tool that printed its restored argument, in an answer that
// names it bare — so every later pass must redact it by value.
import { describe, expect, it } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { builtinCredentialSecretEntries, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { obfuscateMessages } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const KEY = "k".repeat(64);
/** Matches the built-in BearerToken pattern only after its introducer. */
const BEARER = "abcdefghij0123456789xyzQRS";
/** Matches the user pattern below only after `TOKENFILE=`. */
const FILE = "file_271_fixture.txt";
const PLACEHOLDER = /\$\$[A-Z0-9_]+(?::[ULCM])?\$\$/g;

function obfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[
			{ type: "regex", content: "(?<=\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}", friendlyName: "EnvSecret" },
			...builtinCredentialSecretEntries(),
		],
		KEY,
	);
}

const TOOL_OUTPUT = `curl -H "Authorization: Bearer ${BEARER}" https://example.invalid\nTOKENFILE=${FILE}`;

function text(role: "assistant" | "toolResult" | "user", value: string): Message {
	return { role, content: [{ type: "text", text: value }] } as unknown as Message;
}

function textOf(message: Message | undefined): string {
	return (message as unknown as { content: { text: string }[] }).content[0]!.text;
}

function hasRaw(value: string): boolean {
	return value.includes(BEARER) || value.includes(FILE);
}

describe("values minted by a regex are redacted wherever they occur", () => {
	it("redacts a minted value named without its introducer", () => {
		const secrets = obfuscator();
		const sent = secrets.obfuscate(TOOL_OUTPUT);
		const [bearer, file] = sent.match(PLACEHOLDER) ?? [];
		expect(hasRaw(sent)).toBe(false);
		expect(bearer).toBeDefined();
		expect(file).toBeDefined();

		// The same value later, outside the context the regex needs.
		expect(secrets.obfuscate(`The token is ${BEARER}.`)).toBe(`The token is ${bearer}.`);
		expect(secrets.obfuscate(`export T=x${BEARER}y and id_${FILE}`)).toBe(`export T=x${bearer}y and id_${file}`);
		expect(secrets.obfuscate(`cat ./logs/${FILE}`)).toBe(`cat ./logs/${file}`);
	});

	it("round-trips restored display text back to the placeholders the provider wrote", () => {
		const secrets = obfuscator();
		const [bearer, file] = secrets.obfuscate(TOOL_OUTPUT).match(PLACEHOLDER) ?? [];
		for (const answer of [
			`The token is ${bearer} and the file is ${file}.`,
			`export T=x${bearer}y and id_${file}`,
			`\`\`\`\nTOKEN=${bearer}\n\`\`\``,
		]) {
			const restored = secrets.deobfuscate(answer);
			expect(hasRaw(restored)).toBe(true);
			expect(secrets.obfuscate(restored)).toBe(answer);
		}
	});

	it("redacts a bare occurrence in the same text that mints the value", () => {
		const secrets = obfuscator();
		const sent = secrets.obfuscate(`Authorization: Bearer ${BEARER}\nrepeat: ${BEARER}\nglued:x${BEARER}`);
		expect(sent).not.toContain(BEARER);
		const tokens = sent.match(PLACEHOLDER) ?? [];
		expect(tokens.length).toBe(3);
		expect(new Set(tokens).size).toBe(1);
	});

	it("gives the same output on the pass that mints and on every later pass", () => {
		const secrets = obfuscator();
		const first = secrets.obfuscate(TOOL_OUTPUT);
		expect(secrets.obfuscate(TOOL_OUTPUT)).toBe(first);
		// Already-redacted history is a fixed point.
		expect(secrets.obfuscate(first)).toBe(first);
		// A second instance with the same key writes the same bytes.
		expect(obfuscator().obfuscate(TOOL_OUTPUT)).toBe(first);
	});

	it("redacts an earlier message when a later one in the same request mints the value", () => {
		// A fresh process: nothing minted yet, and the answer precedes the text that names the value in context.
		const out = obfuscateMessages(obfuscator(), [
			text("assistant", `The token is ${BEARER} and the file is ${FILE}.`),
			text("toolResult", TOOL_OUTPUT),
		]);
		expect(hasRaw(JSON.stringify(out))).toBe(false);
		// The other order, and one shared instance across requests.
		const secrets = obfuscator();
		const first = obfuscateMessages(secrets, [text("toolResult", TOOL_OUTPUT)]);
		const second = obfuscateMessages(secrets, [
			text("toolResult", TOOL_OUTPUT),
			text("assistant", `The token is ${BEARER}.`),
			text("user", `why is ${FILE} named so?`),
		]);
		expect(hasRaw(JSON.stringify(second))).toBe(false);
		// History already sent keeps its bytes: the prompt-cache prefix is stable.
		expect(textOf(second[0])).toBe(textOf(first[0]));
	});

	it("leaves text alone that no pattern ever matched", () => {
		const secrets = obfuscator();
		const prose = `The token is ${BEARER} and the file is ${FILE}.`;
		// Nothing minted these values, so nothing says they are secret.
		expect(secrets.obfuscate(prose)).toBe(prose);
	});

	it("does not promote short chunks to literals", () => {
		const secrets = new SecretObfuscator(
			[{ type: "regex", content: "(?<=\\bPIN=)[0-9]{8,}", friendlyName: "Pin" }],
			KEY,
		);
		expect(secrets.obfuscate("PIN=12345678")).not.toContain("12345678");
		// Ordinary short words and digits stay readable.
		expect(secrets.obfuscate("retry 1234 times, then 567")).toBe("retry 1234 times, then 567");
	});

	it("redacts a share snapshot whose earlier entry names a value a later entry mints", () => {
		const entry = (id: string, parentId: string | null, value: string) => ({
			type: "message" as const,
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user" as const, content: [{ type: "text" as const, text: value }], timestamp: 1 },
		});
		const entries = [entry("e1", null, `the token ${BEARER} is used below`), entry("e2", "e1", TOOL_OUTPUT)];
		const sm = {
			getHeader: () => ({
				type: "session",
				version: 3,
				id: "s1",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: "/work",
			}),
			getEntries: () => entries,
			getLeafId: () => "e2",
		} as unknown as SessionManager;

		const snapshot = buildShareSnapshot(sm, { obfuscator: obfuscator() });

		expect(hasRaw(JSON.stringify(snapshot))).toBe(false);
		expect(JSON.stringify(entries)).toContain(BEARER);
	});
});
