import { afterEach, describe, expect, it, vi } from "bun:test";
import { PassThrough } from "node:stream";
import { createLoginReadline, pickIndex, promptLine } from "@oh-my-pi/pi-coding-agent/cli/oauth-terminal";

afterEach(() => {
	vi.restoreAllMocks();
});

/** A stream that reports itself as a terminal and records raw-mode switches. */
function terminalInput(): { input: PassThrough & { isTTY: boolean; isRaw: boolean }; rawModes: boolean[] } {
	const rawModes: boolean[] = [];
	const input = Object.assign(new PassThrough(), {
		isTTY: true,
		isRaw: false,
		setRawMode(mode: boolean) {
			rawModes.push(mode);
			input.isRaw = mode;
			return input;
		},
	});
	return { input, rawModes };
}

describe("login prompts", () => {
	it("answers prompts in order from lines piped in before the first prompt, then cancels at EOF", async () => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const input = new PassThrough();
		const rl = createLoginReadline(input, new PassThrough());
		try {
			input.end("2\nsk-test\n");
			// `omp login` loads extension providers between creating the interface and its first prompt.
			await Bun.sleep(0);
			expect(await pickIndex(rl, "Select a provider:", ["a", "b"])).toBe(1);
			expect(await promptLine(rl, "API key: ")).toBe("sk-test");
			await expect(promptLine(rl, "Next: ")).rejects.toThrow("Login cancelled: stdin closed");
		} finally {
			rl.close();
		}
	});

	it("keeps a piped line that arrives with the answer to a waiting prompt", async () => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const input = new PassThrough();
		const rl = createLoginReadline(input, new PassThrough());
		try {
			// `omp auth-broker login` asks the picker at once, then opens the credential store before the key prompt.
			const picked = pickIndex(rl, "Select a provider:", ["a", "b"]);
			input.end("2\nsk-test\n");
			expect(await picked).toBe(1);
			await Bun.sleep(0);
			expect(await promptLine(rl, "API key: ")).toBe("sk-test");
		} finally {
			rl.close();
		}
	});

	it("answers a waiting prompt with a last piped line that has no newline", async () => {
		const input = new PassThrough();
		const rl = createLoginReadline(input, new PassThrough());
		try {
			// A slow producer can print the key without a newline after the prompt is already waiting.
			const answer = promptLine(rl, "API key: ");
			input.end("sk-late");
			expect(await answer).toBe("sk-late");
		} finally {
			rl.close();
		}
	});

	it("answers a terminal prompt only with what is typed after it, in raw mode on that terminal", async () => {
		const { input, rawModes } = terminalInput();
		const rl = createLoginReadline(input, new PassThrough());
		try {
			// A stray Enter while the flow starts must not answer the paste-code prompt with an empty line.
			input.write("\n");
			await Bun.sleep(0);
			const answer = promptLine(rl, "Paste the authorization code: ");
			input.write("code-123\n");
			expect(await answer).toBe("code-123");
			expect(rawModes).toEqual([true, false]);
		} finally {
			rl.close();
		}
	});
});
