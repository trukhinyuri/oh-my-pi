import { afterAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

// The raise sits on line 11 of the synced prelude source, past the end of every cell below.
const checker: EvalPreludeDefinition = {
	name: "checker",
	documentation: "checker",
	javascript: "",
	python: `class _CheckerPrelude:
    """Eval prelude fixture whose helper validates its argument.

    The docstring pads the source, like the much longer built-in preludes, so
    the line that raises is not a line any test cell has.
    """

    def count(self, value):
        """Return value; reject anything that is not an int."""
        if not isinstance(value, int):
            raise TypeError(f"checker.count expects an int, got {type(value).__name__}")
        return value


checker = _CheckerPrelude()
del _CheckerPrelude`,
	exports: ["checker"],
	async invoke() {
		throw new Error("checker has no host calls");
	},
};

function session(preludes: readonly EvalPreludeDefinition[]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getEvalPreludes: () => preludes,
	};
}

/** Every `File "…", line N, in F` frame a traceback shows, in printed order. */
function frames(output: string): string[] {
	return [...output.matchAll(/^\s*File "([^"]+)", line (\d+), in (.+)$/gm)].map(
		// Upstream 325470758a names each cell `<cell-N>` (linecache for inspect.getsource); the number is incidental.
		([, file, line, name]) => `${file.replace(/^<cell-\d+>$/, "<cell>")}:${line} ${name}`,
	);
}

describe("python eval tracebacks", () => {
	afterAll(async () => {
		await disposeAllKernelSessions();
	});

	it("shows only cell frames when a built-in prelude helper rejects an argument", async () => {
		using dir = TempDir.createSync("@omp-py-prelude-tb-");
		const notes = dir.join("notes.txt");
		await Bun.write(notes, "one\ntwo\n");

		const result = await executePython(`name = ${JSON.stringify(notes)}\nread(name, "2")`, {
			sessionId: "python-prelude-traceback-base",
			toolSession: session([]),
			cwd: process.cwd(),
		});

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("TypeError: '>' not supported between instances of 'str' and 'int'");
		expect(frames(result.output)).toEqual(["<cell>:2 <module>"]);
	});

	it("keeps the cell's own frames and drops the frames of a synced prelude", async () => {
		const result = await executePython('def first(values):\n    return checker.count(values[0])\nfirst(["one"])', {
			sessionId: "python-prelude-traceback-synced",
			toolSession: session([checker]),
			cwd: process.cwd(),
		});

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("TypeError: checker.count expects an int, got str");
		expect(frames(result.output)).toEqual(["<cell>:3 <module>", "<cell>:2 first"]);
	});

	it("drops prelude frames from the cause of an error the cell raises", async () => {
		const result = await executePython(
			'try:\n    checker.count("one")\nexcept TypeError as error:\n    raise ValueError("count failed") from error',
			{
				sessionId: "python-prelude-traceback-chained",
				toolSession: session([checker]),
				cwd: process.cwd(),
			},
		);

		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("TypeError: checker.count expects an int, got str");
		expect(result.output).toContain("ValueError: count failed");
		expect(frames(result.output)).toEqual(["<cell>:2 <module>", "<cell>:4 <module>"]);
	});

	// The preludes run under their own filename; only a `%load` script sets `__file__` for cells.
	it("leaves __file__ unset in the cell namespace after the preludes run", async () => {
		const result = await executePython('print(globals().get("__file__", "unset"))', {
			sessionId: "python-prelude-traceback-file",
			toolSession: session([checker]),
			cwd: process.cwd(),
		});

		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("unset");
	});
});
