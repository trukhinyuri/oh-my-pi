// Streamed text must add up to exactly what the finished message restores to:
// `concat(push…) + flush === deobfuscate(whole text)`, however the provider
// cuts the reply into deltas.
import { describe, expect, it } from "bun:test";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { deobfuscateCompactionSummary } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	AssistantStreamRestorer,
	PlaceholderStreamRestorer,
} from "@oh-my-pi/pi-coding-agent/secrets/placeholder-stream";

const VALUE = "file_271_fixture.txt";

function fixture() {
	const obfuscator = new SecretObfuscator(
		[{ type: "regex", content: "(?<=\\bTOKENFILE=)[A-Za-z0-9_.-]{8,}", friendlyName: "EnvSecret" }],
		"test-placeholder-key",
	);
	const placeholder = obfuscator.obfuscate(`TOKENFILE=${VALUE}`).slice("TOKENFILE=".length);
	expect(placeholder).toMatch(/^\$\$ENVSECRET_[A-Z0-9]{4,}:L\$\$$/);
	const restorer = () => new PlaceholderStreamRestorer(token => obfuscator.deobfuscate(token));
	return { obfuscator, placeholder, restorer };
}

function stream(restorer: PlaceholderStreamRestorer, pieces: string[]): { pushed: string[]; flushed: string } {
	const pushed = pieces.map(piece => restorer.push(piece));
	return { pushed, flushed: restorer.flush() };
}

describe("PlaceholderStreamRestorer", () => {
	it("restores a placeholder cut into two deltas at every position", () => {
		const { placeholder, restorer } = fixture();
		const raw = `TOKENFILE=${placeholder} done`;
		const start = raw.indexOf(placeholder);
		for (let cut = start + 1; cut < start + placeholder.length; cut++) {
			const { pushed, flushed } = stream(restorer(), [raw.slice(0, cut), raw.slice(cut)]);
			expect(pushed.join("") + flushed).toBe(`TOKENFILE=${VALUE} done`);
			// Nothing of the token was shown before it was whole.
			expect(pushed[0]).toBe("TOKENFILE=");
			expect(flushed).toBe("");
		}
	});

	it("restores a placeholder cut into three deltas at every pair of positions", () => {
		const { placeholder, restorer } = fixture();
		const raw = `see ${placeholder}.`;
		const start = raw.indexOf(placeholder);
		const end = start + placeholder.length;
		for (let first = start + 1; first < end - 1; first++) {
			for (let second = first + 1; second < end; second++) {
				const { pushed, flushed } = stream(restorer(), [
					raw.slice(0, first),
					raw.slice(first, second),
					raw.slice(second),
				]);
				expect(pushed).toEqual(["see ", "", `${VALUE}.`]);
				expect(flushed).toBe("");
			}
		}
	});

	it("releases a literal `$$` as soon as the next character rules a token out", () => {
		const { restorer } = fixture();
		const shell = restorer();
		expect(shell.push("echo $$")).toBe("echo ");
		expect(shell.held).toBe("$$");
		expect(shell.push(" && wait $$\n")).toBe("$$ && wait $$\n");
		expect(shell.held).toBe("");

		const prices = restorer();
		expect(prices.push("costs $5, see $HOME and $$x")).toBe("costs $5, see $HOME and $$x");
		expect(prices.held).toBe("");
	});

	it("gives back a trailing `$$` when the block ends", () => {
		const { restorer } = fixture();
		const latex = restorer();
		expect(latex.push("$$E = mc^2")).toBe("$$E = mc^2");
		expect(latex.push("$$")).toBe("");
		expect(latex.flush()).toBe("$$");
		expect(latex.held).toBe("");
		// Display math that looks like a token but is none is shown unchanged.
		const upper = restorer();
		expect(upper.push("$$ABCD$$ and $$AB12CD34:L$$")).toBe("$$ABCD$$ and $$AB12CD34:L$$");
	});

	it("emits the same text as restoring the whole string, for any text and any cut", () => {
		const { obfuscator, placeholder, restorer } = fixture();
		const bare = placeholder.replace("ENVSECRET_", "");
		const atoms = [
			"$",
			"$$",
			"$$$",
			"A",
			"B1",
			"ABCD",
			"_",
			":",
			"L",
			":L",
			" ",
			"x",
			"\n",
			placeholder,
			bare,
			"$$ABCD12$$",
			"TOKENFILE=",
		];
		let seed = 0x2f6e2b1;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
			return seed % bound;
		};
		let restoredRounds = 0;
		for (let round = 0; round < 4000; round++) {
			let raw = "";
			for (let count = 1 + next(14); count > 0; count--) raw += atoms[next(atoms.length)];
			const pieces: string[] = [];
			for (let at = 0; at < raw.length;) {
				const size = 1 + next(6);
				pieces.push(raw.slice(at, at + size));
				at += size;
			}
			const { pushed, flushed } = stream(restorer(), pieces);
			const streamed = pushed.join("") + flushed;
			const whole = obfuscator.deobfuscate(raw);
			if (whole !== raw) restoredRounds++;
			if (streamed !== whole) {
				throw new Error(
					`mismatch for ${JSON.stringify(raw)} cut as ${JSON.stringify(pieces)}: ${JSON.stringify(streamed)}`,
				);
			}
		}
		// The comparison is only worth something if tokens were actually restored.
		expect(restoredRounds).toBeGreaterThan(500);
	});

	it("restores a compaction summary handed to listeners, and leaves a plain one alone", () => {
		const { obfuscator, placeholder } = fixture();
		const result = {
			summary: `The token file is TOKENFILE=${placeholder}.`,
			shortSummary: `Found ${placeholder}`,
			firstKeptEntryId: "entry-1",
			tokensBefore: 10,
		};
		expect(deobfuscateCompactionSummary(obfuscator, result)).toEqual({
			...result,
			summary: `The token file is TOKENFILE=${VALUE}.`,
			shortSummary: `Found ${VALUE}`,
		});
		const plain = { summary: "Nothing redacted here.", firstKeptEntryId: "entry-1", tokensBefore: 10 };
		expect(deobfuscateCompactionSummary(obfuscator, plain)).toBe(plain);
		expect(deobfuscateCompactionSummary(undefined, result)).toBe(result);
	});

	it("flushes a stream that closed mid-block with frames that show no resolvable placeholder", () => {
		const { obfuscator, placeholder } = fixture();
		const stream = new AssistantStreamRestorer(token => obfuscator.deobfuscate(token));
		const raw = `TOKENFILE=${placeholder} costs $`;
		const partial = {
			role: "assistant",
			content: [{ type: "text", text: raw }],
		} as unknown as AssistantMessage;
		const shownDeltas: string[] = [];
		for (let at = 0; at < raw.length; at += 5) {
			const delta = raw.slice(at, at + 5);
			const shown = stream.apply({ type: "text_delta", contentIndex: 0, delta, partial }, partial);
			shownDeltas.push(
				shown && shown.assistantMessageEvent.type === "text_delta" ? shown.assistantMessageEvent.delta : delta,
			);
		}
		// No `text_end`: the provider's `done`/`error` closes the stream with a `$` still held.
		const flushed = stream.finish(partial);

		expect(flushed.length).toBe(1);
		const frame = flushed[0]!;
		expect(frame.assistantMessageEvent.type === "text_delta" ? frame.assistantMessageEvent.delta : "").toBe("$");
		expect(shownDeltas.join("") + "$").toBe(`TOKENFILE=${VALUE} costs $`);
		// The frame's message and partial are what the user reads, not the provider's raw partial.
		for (const message of [
			frame.message,
			frame.assistantMessageEvent.type === "text_delta" ? frame.assistantMessageEvent.partial : undefined,
		]) {
			expect(message?.content).toEqual([{ type: "text", text: `TOKENFILE=${VALUE} costs $` }]);
		}
		expect(partial.content).toEqual([{ type: "text", text: raw }]);
		expect(stream.finish(partial)).toEqual([]);
	});

	it("stays linear on a long run that never closes", () => {
		const { restorer } = fixture();
		const run = restorer();
		const body = "A1".repeat(100_000);
		const started = performance.now();
		let out = run.push("$$");
		for (let at = 0; at < body.length; at += 50) out += run.push(body.slice(at, at + 50));
		out += run.push(" end");
		const elapsed = performance.now() - started;
		expect(out).toBe(`$$${body} end`);
		expect(elapsed).toBeLessThan(500);
	});
});
