// A regex finds its secret only in the context it was written for: after a
// `Bearer ` introducer, behind a lookbehind, at a word boundary. Once the value
// is minted it is a secret wherever it stands — in restored display text, in
// the output of a tool that printed its restored argument, in an answer that
// names it bare — so every later pass must redact it by value.
import { describe, expect, it } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { builtinCredentialSecretEntries, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { LiteralIndex } from "@oh-my-pi/pi-coding-agent/secrets/literal-index";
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

describe("LiteralIndex", () => {
	it("finds occurrences left to right, the longest at each start, without overlap", () => {
		const index = new LiteralIndex();
		for (const literal of ["abcdefgh", "abcdefgh1234", "zzzzyyyy0", "12345678"])
			expect(index.add(literal)).toBe(true);
		expect(index.add("abcdefgh")).toBe(false);
		expect(index.add("short")).toBe(false);
		expect(index.size).toBe(4);
		expect(index.added).toEqual(["abcdefgh", "abcdefgh1234", "zzzzyyyy0", "12345678"]);

		const text = "x abcdefgh1234 y abcdefgh z abcdefgh12345678 zzzzyyyy0";
		expect(index.matches(text).map(match => [text.slice(match.start, match.end), match.literal])).toEqual([
			["abcdefgh1234", "abcdefgh1234"],
			["abcdefgh", "abcdefgh"],
			// The longer literal wins at its start; the rest of the run is scanned after it.
			["abcdefgh1234", "abcdefgh1234"],
			["zzzzyyyy0", "zzzzyyyy0"],
		]);
		expect(index.occursIn("nothing here to find at all")).toBe(false);
		expect(index.occursIn("tail 12345678")).toBe(true);
		expect(index.occursIn("1234567")).toBe(false);
		expect(new LiteralIndex().matches(text)).toEqual([]);
	});

	it("agrees with a literal-by-literal search on random text", () => {
		let seed = 0x51f15e;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
			return seed % bound;
		};
		const word = (length: number): string => {
			let out = "";
			while (out.length < length) out += "abcd01"[next(6)];
			return out;
		};
		for (let round = 0; round < 300; round++) {
			const index = new LiteralIndex();
			const literals = Array.from({ length: 1 + next(12) }, () => word(8 + next(5)));
			for (const literal of literals) index.add(literal);
			let text = "";
			for (let part = 0; part < 30; part++)
				text += next(3) === 0 ? literals[next(literals.length)] : word(1 + next(9));
			// Reference: at each position the longest literal that starts there, then skip past it.
			const expected: string[] = [];
			for (let at = 0; at < text.length;) {
				const hit = literals.filter(literal => text.startsWith(literal, at)).sort((a, b) => b.length - a.length)[0];
				if (hit === undefined) {
					at++;
					continue;
				}
				expected.push(`${at}:${hit}`);
				at += hit.length;
			}
			expect(index.matches(text).map(match => `${match.start}:${match.literal}`)).toEqual(expected);
			expect(index.occursIn(text)).toBe(expected.length > 0);
		}
	});
});

describe("minting many values stays near the cost of not minting", () => {
	// Before the index: one sorted list and three detector regexes were rebuilt per
	// mint and the text was swept once per value — 20 s for the first case and 83 s
	// for the second on the same machine. The bounds are loose on purpose.
	let seed = 12345;
	const next = (): number => {
		seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
		return seed;
	};
	const token = (): string => {
		let out = "";
		while (out.length < 28) out += next().toString(36);
		return out.slice(0, 28);
	};
	const words = ["function", "return", "const", "import", "value", "export", "string", "number", "await", "session"];
	let prose = "";
	while (prose.length < 1_000_000) prose += words[next() % words.length] + (next() % 9 === 0 ? "\n" : " ");

	it("redacts a 1 MB tool result holding 1000 distinct tokens in bounded time", () => {
		const tokens = Array.from({ length: 1000 }, token);
		let log = "";
		for (let i = 0; i < tokens.length; i++) {
			log += `${prose.slice(i * 1000, (i + 1) * 1000)}\nAuthorization: Bearer ${tokens[i]}\nagain ${tokens[i]}\n`;
		}
		const secrets = new SecretObfuscator(builtinCredentialSecretEntries(), KEY);

		const started = performance.now();
		const out = obfuscateMessages(secrets, [text("toolResult", log)]);
		const elapsed = performance.now() - started;

		const sent = textOf(out[0]);
		expect(tokens.some(value => sent.includes(value))).toBe(false);
		expect(elapsed).toBeLessThan(8000);
	});

	it("mints 3000 values one call at a time in bounded time, and re-sends clean history cheaply", () => {
		const secrets = new SecretObfuscator(builtinCredentialSecretEntries(), KEY);
		const tokens = Array.from({ length: 3000 }, token);

		const started = performance.now();
		for (const value of tokens) secrets.obfuscate(`Authorization: Bearer ${value}`);
		const minting = performance.now() - started;

		const history = Array.from({ length: 200 }, (_, i) =>
			text("user", `${prose.slice(i * 5000, i * 5000 + 5000)} #${i}`),
		);
		obfuscateMessages(secrets, history);
		secrets.obfuscate(`Authorization: Bearer ${token()}`);
		const resendStarted = performance.now();
		const resent = obfuscateMessages(secrets, history);
		const resend = performance.now() - resendStarted;

		expect(resent).toBe(history);
		expect(secrets.obfuscate(`bare ${tokens[1500]} here`)).not.toContain(tokens[1500]!);
		expect(minting).toBeLessThan(8000);
		expect(resend).toBeLessThan(2000);
	});
});
