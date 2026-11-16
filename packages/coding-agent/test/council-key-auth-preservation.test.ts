import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { CouncilKeyAuthError, CouncilKeyStore, verifyCouncilKeys } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { TempDir } from "@oh-my-pi/pi-utils";

// Generated keys in a temporary store only. No secret-tool call and no real user key paths.
describe("council authentication failure preserves wrapped keys", () => {
	it("rejects a wrong KEK without replacing the original signing key", async () => {
		using dir = TempDir.createSync("@council-auth-preserve-");
		const paths = resolveCouncilPaths({
			root: dir.join("council"),
			memoryRoot: dir.join("mem"),
			runtimeDir: dir.path(),
		});
		const original = Buffer.alloc(32, 1);
		const signing = await new CouncilKeyStore(paths, { getKek: async () => original }).signingKey();
		const names = (await fs.readdir(paths.keysDir)).filter(name => name.endsWith(".key")).sort();
		const before = await Promise.all(names.map(name => fs.readFile(`${paths.keysDir}/${name}`)));
		const creates: boolean[] = [];
		const wrong = new CouncilKeyStore(paths, {
			getKek: async ({ create }) => {
				creates.push(create);
				return Buffer.alloc(32, 2);
			},
		});
		await expect(wrong.signingKey()).rejects.toThrow();
		expect(creates).toEqual([false]);
		expect((await fs.readdir(paths.keysDir)).filter(name => name.endsWith(".key")).sort()).toEqual(names);
		const after = await Promise.all(names.map(name => fs.readFile(`${paths.keysDir}/${name}`)));
		expect(after).toEqual(before);
		expect(await new CouncilKeyStore(paths, { getKek: async () => original }).signingKey()).toEqual(signing);
	});
});

describe("council key store health (doctor)", () => {
	it("names a replaced KEK as such and stays read-only", async () => {
		using dir = TempDir.createSync("@council-auth-doctor-");
		const paths = resolveCouncilPaths({
			root: dir.join("council"),
			memoryRoot: dir.join("mem"),
			runtimeDir: dir.path(),
		});
		expect((await verifyCouncilKeys(paths.keysDir, { getKek: async () => Buffer.alloc(32, 1) })).ok).toBe(true);
		await new CouncilKeyStore(paths, { getKek: async () => Buffer.alloc(32, 1) }).signingKey();
		const creates: boolean[] = [];
		const wrong = await verifyCouncilKeys(paths.keysDir, {
			getKek: async ({ create }) => {
				creates.push(create);
				return Buffer.alloc(32, 2);
			},
		});
		expect(wrong.ok).toBe(false);
		expect(wrong.detail).toContain("signing.key does not authenticate");
		expect(wrong.detail).toContain("Do not delete keys");
		expect(creates).toEqual([false]);
		await expect(
			new CouncilKeyStore(paths, { getKek: async () => Buffer.alloc(32, 2) }).signingKey(),
		).rejects.toThrow(CouncilKeyAuthError);
		expect(await verifyCouncilKeys(paths.keysDir, { getKek: async () => Buffer.alloc(32, 1) })).toMatchObject({
			ok: true,
		});
	});
});
