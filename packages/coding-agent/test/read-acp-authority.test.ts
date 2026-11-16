import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Only generated, nonsecret test data; never point these tests at a real credential store.
const DISK_TEXT = Array.from(
	{ length: 80 },
	(_, n) => `export function sample${n}() { return "disk-only-marker"; }`,
).join("\n");
function session(cwd: string, bridge?: ClientBridge): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated(),
		getClientBridge: bridge ? () => bridge : undefined,
	};
}

describe("ACP read authority", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-acp-authority-"));
	});
	afterEach(async () => {
		await removeWithRetries(dir);
	});

	for (const [name, selector, body] of [
		["plain.txt", ":raw", DISK_TEXT],
		["ranges.txt", ":1-2,5-6:raw", DISK_TEXT],
		["summary.ts", "", DISK_TEXT],
		["state.json", "", '{"fixture":"disk-only-marker"}'],
	]) {
		it(`does not expose disk content after explicit denial: ${name}${selector}`, async () => {
			const file = path.join(dir, name!);
			await fs.writeFile(file, body!);
			const refusal = Object.assign(new Error("read refused: fixture is a credential store"), { code: -32602 });
			const bridge: ClientBridge = {
				capabilities: { readTextFile: true },
				readTextFile: async () => {
					throw refusal;
				},
			};
			await expect(new ReadTool(session(dir, bridge)).execute("denied", { path: file + selector })).rejects.toThrow(
				"read refused",
			);
		});
	}

	it("does not infer local permission from a runtime unsupported-method response", async () => {
		const file = path.join(dir, "unavailable.txt");
		await fs.writeFile(file, DISK_TEXT);
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				throw Object.assign(new Error("Method not found"), { code: -32601 });
			},
		};
		await expect(new ReadTool(session(dir, bridge)).execute("unsupported", { path: file + ":raw" })).rejects.toThrow(
			"Method not found",
		);
	});

	for (const bridge of [undefined, { capabilities: { readTextFile: false } }]) {
		it(`retains permitted local reads when capability is ${bridge ? "false" : "absent"}`, async () => {
			const file = path.join(dir, "local.txt");
			await fs.writeFile(file, "disk-only-marker\n");
			const result = await new ReadTool(session(dir, bridge)).execute("local", { path: file + ":raw" });
			expect(result.content.some(block => block.type === "text" && block.text.includes("disk-only-marker"))).toBe(
				true,
			);
		});
	}
});
