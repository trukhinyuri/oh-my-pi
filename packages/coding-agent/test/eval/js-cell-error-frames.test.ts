import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { TempDir } from "@oh-my-pi/pi-utils";

// Run from a checkout, every file under `packages/` is omp's own code. A frame names it by path or by file:// URL.
const OMP_PACKAGES_DIR = path.resolve(import.meta.dir, "../../..");
const OMP_PACKAGES_URL = Bun.pathToFileURL(OMP_PACKAGES_DIR).href;

const refusingPrelude: EvalPreludeDefinition = {
	name: "fixture",
	documentation: "fixture",
	javascript: `{ globalThis.fixture = { invoke: parameters => __omp_prelude__("fixture", parameters) }; }`,
	python: "",
	exports: ["fixture"],
	async invoke() {
		throw new ToolError("fixture refused the call");
	},
};

function frameLines(output: string): string[] {
	return output.split("\n").filter(line => /^\s+at /.test(line));
}

function ompFrameLines(output: string): string[] {
	return frameLines(output).filter(line => line.includes(OMP_PACKAGES_DIR) || line.includes(OMP_PACKAGES_URL));
}

describe("JS eval error frames", () => {
	let project: TempDir;
	let session: ToolSession;

	beforeAll(async () => {
		project = await TempDir.create("@omp-js-error-frames-");
		await Bun.write(
			project.join("node_modules", "user-lib", "package.json"),
			JSON.stringify({ name: "user-lib", type: "module", main: "index.js" }),
		);
		await Bun.write(
			project.join("node_modules", "user-lib", "index.js"),
			'export function explode() {\n\tthrow new Error("user package failed");\n}\n',
		);
		session = {
			cwd: project.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
			getEvalPreludes: () => [refusingPrelude],
		};
	});

	afterAll(async () => {
		await disposeAllVmContexts();
		await project.remove();
	});

	async function run(code: string) {
		return await executeJs(code, { sessionId: "js-cell-error-frames", session, cwd: project.path() });
	}

	it("prints a host ToolError raised through a prelude without omp's stack", async () => {
		const result = await run("await fixture.invoke({})");
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("ToolError: fixture refused the call");
		expect(frameLines(result.output)).toEqual([]);
	});

	it("keeps the cell's own frames and counts the omp frames it hides", async () => {
		const result = await run('function inner() {\n\tthrow new Error("cell failed");\n}\ninner();');
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("Error: cell failed");
		const frames = frameLines(result.output);
		expect(frames.some(line => line.includes("at inner (js-cell-"))).toBe(true);
		expect(ompFrameLines(result.output)).toEqual([]);
		expect(result.output).toMatch(
			/^\s+\(\d+ omp frames? hidden(?:; catch the error and print e\.stack to see them)?\)$/m,
		);
	});

	it("hides omp's prelude frames that are reported by file:// URL", async () => {
		// The JS prelude runs without a source URL of its own, so its frames carry the runtime module's file:// URL.
		const result = await run('await read("x.txt", [1]);');
		expect(result.exitCode).toBe(1);
		expect(frameLines(result.output).some(line => line.includes("js-cell-"))).toBe(true);
		expect(ompFrameLines(result.output)).toEqual([]);
	});

	it("keeps frames from a package in the user's own node_modules", async () => {
		const result = await run('import { explode } from "user-lib";\nexplode();');
		expect(result.exitCode).toBe(1);
		const userFrame = path.join("node_modules", "user-lib", "index.js");
		expect(frameLines(result.output).some(line => line.includes(userFrame))).toBe(true);
	});
});
