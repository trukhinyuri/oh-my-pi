import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { CouncilKeyStore, type KekProvider, SecretToolKekProvider } from "@oh-my-pi/pi-coding-agent/council/crypto";
import { resolveCouncilPaths } from "@oh-my-pi/pi-coding-agent/council/paths";
import { TempDir } from "@oh-my-pi/pi-utils";

function councilPaths(dir: TempDir) {
	return resolveCouncilPaths({ root: dir.join("council"), memoryRoot: dir.join("mem"), runtimeDir: dir.path() });
}

/** A keyring that is locked: nothing readable, but it would accept a store (the 06.11.2026 boot race). */
function lockedKeyring(minted: Buffer[]): KekProvider {
	return {
		getKek: async ({ create }) => {
			if (!create) throw new Error("keyring locked");
			const kek = Buffer.alloc(32, minted.length + 7);
			minted.push(kek);
			return kek;
		},
	};
}

describe("council KEK", () => {
	it("never mints a new KEK once a key is wrapped under the old one", async () => {
		const dir = TempDir.createSync("@council-kek-");
		try {
			const paths = councilPaths(dir);
			const original = Buffer.alloc(32, 1);
			const signing = await new CouncilKeyStore(paths, { getKek: async () => original }).signingKey();

			const minted: Buffer[] = [];
			const restarted = new CouncilKeyStore(paths, lockedKeyring(minted));
			await expect(restarted.signingKey()).rejects.toThrow("keyring locked");
			await expect(restarted.encrypt("vera", new Uint8Array([1, 2, 3]))).rejects.toThrow("keyring locked");
			expect(minted).toHaveLength(0);

			const unlocked = new CouncilKeyStore(paths, { getKek: async () => original });
			expect(await unlocked.signingKey()).toEqual(signing);
		} finally {
			dir.removeSync();
		}
	});

	it("mints the KEK on first use of an empty key store", async () => {
		const dir = TempDir.createSync("@council-kek-");
		try {
			const minted: Buffer[] = [];
			const keys = new CouncilKeyStore(councilPaths(dir), lockedKeyring(minted));
			const signing = await keys.signingKey();
			expect(signing).toHaveLength(32);
			expect(minted).toHaveLength(1);
		} finally {
			dir.removeSync();
		}
	});

	it("SecretToolKekProvider does not store a KEK when lookup fails and keys exist", async () => {
		const dir = TempDir.createSync("@council-kek-tool-");
		try {
			const calls = dir.join("calls.log");
			const fake = dir.join("secret-tool");
			await fs.writeFile(
				fake,
				`#!/bin/sh\necho "$1" >> '${calls}'\n[ "$1" = lookup ] && { echo 'Cannot get secret of a locked object' >&2; exit 1; }\ncat > /dev/null\nexit 0\n`,
				{ mode: 0o755 },
			);
			await expect(new SecretToolKekProvider(fake).getKek({ create: false })).rejects.toThrow(
				"Cannot get secret of a locked object",
			);
			expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toEqual(["lookup"]);
		} finally {
			dir.removeSync();
		}
	});
});
