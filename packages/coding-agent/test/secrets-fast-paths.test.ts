import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { obfuscateMessages, obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { type SecretEntry, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import {
	SecretValueSet,
	sanitizedLabelCollidesWithSecret,
	sanitizeForCollisionCheck,
} from "@oh-my-pi/pi-coding-agent/secrets/placeholder";

describe("SecretObfuscator batch scans", () => {
	it("rescans a string after a mint earlier in the same batch resolves the placeholder key", () => {
		// Collection scans both messages before the key exists, so the second
		// one is literal-free then. Redacting the first mints a placeholder,
		// which resolves the key and registers it as a literal; the second
		// message must be rescanned, not reported clean from the stale scan.
		const key = "lazy-placeholder-key-0123456789";
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "tok_[a-z0-9]+" }], () => key);
		const messages: Message[] = [
			{ role: "user", content: "use tok_abc123 here", timestamp: 1 },
			{ role: "user", content: `the key is ${key}`, timestamp: 2 },
		];

		const output = JSON.stringify(obfuscateMessages(obfuscator, messages));

		expect(output).not.toContain("tok_abc123");
		expect(output).not.toContain(key);
	});
});

describe("SecretObfuscator scans across batches", () => {
	const key = "lazy-placeholder-key-0123456789";
	const entries: SecretEntry[] = [
		{ type: "plain", content: "hunter2-plain-secret" },
		{ type: "regex", content: "tok_[a-z0-9]+" },
	];
	const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

	const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
	const assistant = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp,
	});
	const toolResult = (toolCallId: string, text: string, timestamp: number, image = false): ToolResultMessage => ({
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: image
			? [
					{ type: "text", text },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				]
			: [{ type: "text", text }],
		isError: false,
		timestamp,
	});

	/**
	 * The context of each request of one session: tool results, an image, a
	 * regex secret that mints (and resolves the lazy key), a literal secret, an
	 * edit of earlier messages, a compaction, and a secret first seen after it.
	 */
	function requests(): Message[][] {
		const first = [
			user("start the task", 1),
			assistant(
				[
					{ type: "thinking", thinking: "plan the read", thinkingSignature: "sig-1" },
					{ type: "text", text: "reading" },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "cat a.txt" } },
				],
				2,
			),
			toolResult("call_1", "file a contents", 3),
		];
		const second = [
			...first,
			assistant(
				[
					{ type: "text", text: "found a token" },
					{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "echo tok_abc123" } },
				],
				4,
			),
			toolResult("call_2", "tok_abc123 printed", 5, true),
		];
		const third = [...second, user(`the key is ${key} and the password is hunter2-plain-secret`, 6)];
		const edited = [user("start the task, edited", 1), ...third.slice(1, 2), toolResult("call_1", "file a, v2", 3)];
		const fourth = [...edited, ...third.slice(3)];
		const compacted = [user("summary: earlier work printed tok_abc123", 7), ...fourth.slice(-3)];
		const fifth = [...compacted, user("a new token tok_zzz999 appears", 8)];
		return [first, second, third, fourth, compacted, fifth];
	}

	/** Both outbound passes a request makes: converted messages, then the provider context. */
	function redactRequest(obfuscator: SecretObfuscator, messages: Message[], flush: boolean): string {
		// Two empty batches retire every retained scan, so the next batch scans from scratch.
		const recompute = () => {
			if (!flush) return;
			obfuscator.batch(() => undefined);
			obfuscator.batch(() => undefined);
		};
		recompute();
		const converted = obfuscateMessages(obfuscator, messages);
		recompute();
		const provider = obfuscateProviderContext(obfuscator, { systemPrompt: ["system"], messages: converted });
		return JSON.stringify([converted, provider.messages]);
	}

	it("redacts every request exactly as a from-scratch scan does", () => {
		const incremental = new SecretObfuscator(entries, () => key);
		const reference = new SecretObfuscator(entries, () => key);

		const outputs = requests().map(messages => {
			const expected = redactRequest(reference, messages, true);
			expect(redactRequest(incremental, messages, false)).toBe(expected);
			return expected;
		});

		const all = outputs.join("\n");
		expect(all).not.toContain("tok_abc123");
		expect(all).not.toContain("tok_zzz999");
		expect(all).not.toContain("hunter2-plain-secret");
		expect(all).not.toContain(key);
		expect(all).toContain(PNG_1X1);
	});

	it("rescans a retained string once a later batch registers a literal it contains", () => {
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "tok_[a-z0-9]+" }], () => key);
		const keyMessage = user(`the key is ${key}`, 1);
		// The key is not a secret until a regex mint resolves it.
		expect(JSON.stringify(obfuscateMessages(obfuscator, [keyMessage]))).toContain(key);

		obfuscateMessages(obfuscator, [user("use tok_abc123 here", 2)]);

		expect(JSON.stringify(obfuscateMessages(obfuscator, [keyMessage]))).not.toContain(key);
	});
});

describe("SecretObfuscator probe gating", () => {
	it("redacts a case-insensitive unicode match whose probe only appears after lower-casing", () => {
		// U+212A KELVIN SIGN lower-cases to "k", and a `u`-flag case-insensitive
		// regex matches it, but a non-unicode `i` probe scan would not: the
		// probe gate must not skip this non-ASCII text.
		const obfuscator = new SecretObfuscator([
			{ type: "regex", content: "kelvin[0-9]{8}", flags: "iu", literalPrefixes: ["kelvin"] },
		]);
		const secret = "\u212Aelvin12345678";

		const output = obfuscator.obfuscate(`token ${secret} here`);

		expect(output).not.toContain(secret);
		expect(obfuscator.deobfuscate(output)).toBe(`token ${secret} here`);
	});
});

describe("SecretObfuscator text that is only placeholders", () => {
	// "TOKABC123" is OTHERSECRET's friendly label and also the normalized form
	// of `tok_abc123`, which the regex protects.
	const entries: SecretEntry[] = [
		{ type: "plain", content: "OTHERSECRET", friendlyName: "TOKABC123" },
		{ type: "regex", content: "tok_[a-z0-9]+" },
	];

	it("leaves already-redacted text unchanged", () => {
		const obfuscator = new SecretObfuscator(entries);
		const redacted = obfuscator.obfuscate("use OTHERSECRET now");
		expect(redacted).toMatch(/^use \$\$TOKABC123_[A-Z0-9]+:U\$\$ now$/);
		expect(obfuscator.obfuscate(redacted)).toBe(redacted);
	});

	it("still strips a friendly prefix that a shared collision value makes unsafe", () => {
		const obfuscator = new SecretObfuscator(entries);
		const output = obfuscator.obfuscate("see $$TOKABC123_OLDHASH:L$$ here", new SecretValueSet(["tok_abc123"]));
		expect(output).toBe("see $$OLDHASH:L$$ here");
	});

	it("still redacts a configured literal next to existing placeholders", () => {
		const obfuscator = new SecretObfuscator(entries);
		const redacted = obfuscator.obfuscate("use OTHERSECRET now");
		const output = obfuscator.obfuscate(`${redacted} and OTHERSECRET again`);
		expect(output).not.toContain("OTHERSECRET");
	});

	it("still redacts a regex match next to existing placeholders", () => {
		const obfuscator = new SecretObfuscator(entries);
		const redacted = obfuscator.obfuscate("use OTHERSECRET now");
		const output = obfuscator.obfuscate(`${redacted} and tok_abcdef12`);
		expect(output).not.toContain("tok_abcdef12");
		expect(obfuscator.deobfuscate(output)).toBe("use OTHERSECRET now and tok_abcdef12");
	});
});

describe("SecretValueSet.collidesWithLabel", () => {
	function naive(values: ReadonlySet<string>, label: string): boolean {
		for (const value of values) {
			if (sanitizedLabelCollidesWithSecret(label, sanitizeForCollisionCheck(value))) return true;
		}
		return false;
	}

	it("tracks values sharing one normalized form across delete", () => {
		const values = new SecretValueSet(["ab-c", "ABC"]);
		expect(values.collidesWithLabel("XABCX")).toBe(true);
		values.delete("ab-c");
		expect(values.collidesWithLabel("XABCX")).toBe(true);
		values.delete("ABC");
		expect(values.collidesWithLabel("XABCX")).toBe(false);
	});

	it("never matches values that normalize to nothing", () => {
		const values = new SecretValueSet(["---", "__"]);
		expect(values.collidesWithLabel("ANYLABEL")).toBe(false);
		expect(values.collidesWithLabel("")).toBe(false);
	});

	it("flags a display-capped label that is a prefix of a longer secret", () => {
		const secret = "A".repeat(20) + "B".repeat(20);
		const values = new SecretValueSet([secret]);
		expect(values.collidesWithLabel(secret.slice(0, 31))).toBe(false);
		expect(values.collidesWithLabel(secret.slice(0, 32))).toBe(true);
		expect(values.collidesWithLabel(secret.slice(0, 33))).toBe(true);
		expect(values.collidesWithLabel(`${secret.slice(0, 32)}Z`)).toBe(false);
	});

	it("matches the per-member check across random add, delete and clear", () => {
		let seed = 0x5eed;
		const random = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed / 0x7fffffff;
		};
		const alphabet = ["A", "B", "1", "_", "-", "a", "b"];
		const word = (length: number) =>
			Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");

		for (let round = 0; round < 500; round++) {
			const values = new SecretValueSet();
			const plain = new Set<string>();
			for (let step = 0; step < 12; step++) {
				const action = random();
				if (action < 0.6) {
					const value = word(Math.floor(random() * 45));
					values.add(value);
					plain.add(value);
				} else if (action < 0.9 && plain.size > 0) {
					const value = [...plain][Math.floor(random() * plain.size)]!;
					values.delete(value);
					plain.delete(value);
				} else if (action >= 0.97) {
					values.clear();
					plain.clear();
				}
				// Labels straddle the 32-char display cap where the prefix rule applies.
				const label = sanitizeForCollisionCheck(word(28 + Math.floor(random() * 10)));
				expect(values.collidesWithLabel(label)).toBe(naive(plain, label));
				const short = sanitizeForCollisionCheck(word(Math.floor(random() * 8)));
				expect(values.collidesWithLabel(short)).toBe(naive(plain, short));
			}
		}
	});
});
