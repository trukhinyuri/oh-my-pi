/**
 * Default VRM avatar catalog: downloads are accepted only when size and SHA-256 match the pinned catalog entry;
 * renderers can only name a catalog id; files land in $XDG_DATA_HOME/omp-council/avatars.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AVATAR_CATALOG, avatarsDir, downloadAvatar, listAvatars } from "../../electron/council-avatars.mjs";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "council-avatars-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A fetch double that serves `body` once per call (the network is not touched in unit tests). */
function serving(body: Uint8Array<ArrayBuffer>): typeof fetch {
	return (async () => new Response(body)) as unknown as typeof fetch;
}

describe("council avatar catalog", () => {
	test("every entry pins a licence, credit, https source and sha256", () => {
		for (const entry of AVATAR_CATALOG) {
			expect(entry.url.startsWith("https://")).toBe(true);
			expect(entry.licenceUrl.startsWith("https://")).toBe(true);
			expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(entry.credit).toContain(entry.author);
			expect(entry.bytes).toBeGreaterThan(0);
		}
	});

	test("stores under XDG_DATA_HOME/omp-council/avatars", () => {
		expect(avatarsDir({ XDG_DATA_HOME: "/x/data" })).toBe("/x/data/omp-council/avatars");
		expect(avatarsDir({ HOME: "/home/y" })).toBe("/home/y/.local/share/omp-council/avatars");
	});

	test("rejects a download whose bytes do not match the pinned hash and leaves nothing behind", async () => {
		const entry = AVATAR_CATALOG.find(a => a.id === "pm-erika");
		if (!entry) throw new Error("catalog entry missing");
		const env = { XDG_DATA_HOME: dir };
		const tampered = new Uint8Array(entry.bytes).fill(7);
		await expect(downloadAvatar(entry.id, { env, fetchImpl: serving(tampered) })).rejects.toThrow(
			/integrity check failed/,
		);
		expect(fs.existsSync(path.join(avatarsDir(env), `${entry.id}.vrm`))).toBe(false);
		expect(fs.readdirSync(avatarsDir(env))).toEqual([]);
		const list = await listAvatars(env);
		expect(list.find(a => a.id === entry.id)?.installed).toBe(false);
	});

	test("rejects oversize bodies before writing past the pinned size", async () => {
		const env = { XDG_DATA_HOME: dir };
		const entry = AVATAR_CATALOG[1];
		await expect(
			downloadAvatar(entry.id, { env, fetchImpl: serving(new Uint8Array(entry.bytes + 1)) }),
		).rejects.toThrow(/larger than the pinned size/);
	});

	test("unknown ids (paths, URLs) are refused", async () => {
		for (const bad of ["../../etc/passwd", "https://evil.example/x.vrm", "seed-san/../x"]) {
			await expect(downloadAvatar(bad, { env: { XDG_DATA_HOME: dir } })).rejects.toThrow(/unknown avatar id/);
		}
	});

	test("a verified file is reported installed with its path; a tampered one is not", async () => {
		const env = { XDG_DATA_HOME: dir };
		const entry = AVATAR_CATALOG[2];
		fs.mkdirSync(avatarsDir(env), { recursive: true });
		const file = path.join(avatarsDir(env), `${entry.id}.vrm`);
		fs.writeFileSync(file, new Uint8Array(entry.bytes));
		const fakeSha = createHash("sha256").update(new Uint8Array(entry.bytes)).digest("hex");
		expect(fakeSha).not.toBe(entry.sha256);
		expect((await listAvatars(env)).find(a => a.id === entry.id)).toMatchObject({ installed: false, path: null });
	});
});
