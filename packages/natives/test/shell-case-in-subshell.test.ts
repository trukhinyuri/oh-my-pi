import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeShell } from "../native/index.js";

// `case` commands inside `( … )` and `$( … )` must run as in bash: the `)`
// after `esac` closes the subshell, and the `)` ending a pattern does not
// close the substitution. The brush engine's tokenizer took the pattern's `)`
// for the end of the subshell and failed with a syntax error; obash must keep
// parsing these as bash does.

let cwd: string;

beforeAll(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "natives-case-subshell-"));
});

afterAll(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

async function run(command: string): Promise<{ exitCode: number | undefined; output: string }> {
	let output = "";
	const result = await executeShell({ command, cwd, timeoutMs: 30_000 }, (error, chunk) => {
		if (!error) output += chunk;
	});
	return { exitCode: result.exitCode, output };
}

describe("shell: case statements inside subshells and command substitutions", () => {
	it("runs a case statement in a subshell and in command substitutions", async () => {
		if (process.platform === "win32") return;
		for (const [command, expected] of [
			["(case x in x) echo y;; esac)", "y\n"],
			['v=$(case x in x) echo z;; esac); echo "$v"', "z\n"],
			['echo "$(case x in x) echo q;; esac)"', "q\n"],
			["echo $( (case x in x) echo n;; esac) )", "n\n"],
		] as const) {
			const { exitCode, output } = await run(command);
			expect([command, exitCode]).toEqual([command, 0]);
			expect([command, output]).toEqual([command, expected]);
		}
	});

	it("keeps alternation and nested substitutions inside the case", async () => {
		if (process.platform === "win32") return;
		for (const [command, expected] of [
			['echo "$(case y in x) echo no;; y|z) echo yz;; esac)"', "yz\n"],
			["(case x in (x) echo paren;; esac)", "paren\n"],
			[
				'x=$( case a in a) printf \'nested %s\' "$(case b in b) echo deep;; esac)";; esac ); echo "$x"',
				"nested deep\n",
			],
			["f() { case $1 in a) echo A;; *) echo other;; esac; }; echo $(f a) $(f b)", "A other\n"],
		] as const) {
			const { exitCode, output } = await run(command);
			expect([command, exitCode]).toEqual([command, 0]);
			expect([command, output]).toEqual([command, expected]);
		}
	});
});
