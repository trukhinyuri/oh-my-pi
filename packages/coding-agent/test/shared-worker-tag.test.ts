/**
 * `sharedWorkerTag` lets a client tell a shared worker left over from a
 * previous compiled binary (same VERSION, replaced in place) from one started
 * by the current executable.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { sharedWorkerTag } from "@oh-my-pi/pi-coding-agent/subprocess/shared-worker";

const original = process.env.PI_COMPILED;

afterEach(() => {
	if (original === undefined) delete process.env.PI_COMPILED;
	else process.env.PI_COMPILED = original;
});

describe("sharedWorkerTag", () => {
	it("returns the base tag unchanged when not running a compiled binary", () => {
		delete process.env.PI_COMPILED;
		expect(sharedWorkerTag("18.17.0")).toBe("18.17.0");
		expect(sharedWorkerTag("")).toBe("");
	});

	it("returns the explicit launch tag without executable inode/mtime drift for a compiled binary", () => {
		process.env.PI_COMPILED = "1";
		expect(sharedWorkerTag("mnemopi-embed-v1")).toBe("mnemopi-embed-v1");
		expect(sharedWorkerTag("18.17.0")).toBe("18.17.0");
		expect(sharedWorkerTag("")).toBe("");
	});
});
