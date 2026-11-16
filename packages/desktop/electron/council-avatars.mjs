// Default VRM avatars: a fixed catalog of models whose licence allows this use, downloaded on demand from the
// original publisher (never committed or re-hosted), verified by size + SHA-256, stored under
// $XDG_DATA_HOME/omp-council/avatars/. Renderers can only name a catalog id; URLs and paths come from here.
//
// Licences verified 2026-10-31 on the primary pages and in each file's embedded VRM meta:
// - Seed-san: VRM Public License 1.0 (https://vrm.dev/en/licenses/1.0/), meta avatarPermission=everyone,
//   commercialUsage=corporation, allowRedistribution=true, creditNotation=required → credit "VirtualCast, Inc.".
//   Source README: https://github.com/vrm-c/vrm-specification/blob/837f156dbce43ad69183ce1bdab549961ae1c1ee/samples/Seed-san/README.md
// - 100Avatars (Polygonal Mind): CC0 per release notes https://github.com/PolygonalMind/100Avatars/releases/tag/v24.02.1
//   and meta licenseName=CC0, allowedUserName=Everyone, commercialUssageName=Allow; files served from Arweave as listed
//   in https://github.com/ToxSam/open-source-avatars/blob/main/data/avatars/100avatars-r1.json.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const AVATAR_CATALOG = Object.freeze([
	{
		id: "seed-san",
		name: "Seed-san",
		author: "VirtualCast, Inc.",
		licence: "VRM Public License 1.0",
		licenceUrl: "https://vrm.dev/en/licenses/1.0/",
		credit: "Seed-san — VirtualCast, Inc. — VRM Public License 1.0",
		pageUrl:
			"https://github.com/vrm-c/vrm-specification/tree/837f156dbce43ad69183ce1bdab549961ae1c1ee/samples/Seed-san",
		url: "https://raw.githubusercontent.com/vrm-c/vrm-specification/837f156dbce43ad69183ce1bdab549961ae1c1ee/samples/Seed-san/vrm/Seed-san.vrm",
		bytes: 10_917_800,
		sha256: "624d0d554bc205bbdc33e22a68a2c3c20edebb3e573011ead8878a65e5329b23",
		vrmVersion: "1.0",
	},
	{
		id: "pm-erika",
		name: "Erika",
		author: "Polygonal Mind",
		licence: "CC0 1.0",
		licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
		credit: "Erika (100Avatars #053) — Polygonal Mind — CC0",
		pageUrl: "https://github.com/PolygonalMind/100Avatars/releases/tag/v24.02.1",
		url: "https://arweave.net/GZkfa0SNnrBWluRL_pXpakg7T3K3d4l87__wR4mD3UM",
		bytes: 1_548_672,
		sha256: "ac2030d23c791065e5cd596e251257269bc55b8c76b29a6ebf183bcfe8c7c1f7",
		vrmVersion: "0.x",
	},
	{
		id: "pm-kyle",
		name: "Kyle",
		author: "Polygonal Mind",
		licence: "CC0 1.0",
		licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
		credit: "Kyle (100Avatars #069) — Polygonal Mind — CC0",
		pageUrl: "https://github.com/PolygonalMind/100Avatars/releases/tag/v24.02.1",
		url: "https://arweave.net/0E5wEEVl5VGCcuGVQylq3dpC3TClLR3JhuhEyhYh7NQ",
		bytes: 1_797_644,
		sha256: "ada231a97a93df38f5337edc10be6ce646a93da86fecdf241ad4a85583e54ff0",
		vrmVersion: "0.x",
	},
	{
		id: "pm-olivia",
		name: "Olivia",
		author: "Polygonal Mind",
		licence: "CC0 1.0",
		licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
		credit: "Olivia (100Avatars #056) — Polygonal Mind — CC0",
		pageUrl: "https://github.com/PolygonalMind/100Avatars/releases/tag/v24.02.1",
		url: "https://arweave.net/MgsNlTetzAoVEC6E-lswj65vp7StkOZXXd5OjjqzYZI",
		bytes: 1_699_736,
		sha256: "d2597a8e0f6fbfc6c1e77886b737cea9cd9d2640474dc5cb5eafc847376a2473",
		vrmVersion: "0.x",
	},
]);

const MAX_BYTES = 64 * 1024 * 1024;

export function avatarsDir(env = process.env) {
	const dataHome = env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), ".local", "share");
	return path.join(dataHome, "omp-council", "avatars");
}

function entryFor(id) {
	const entry = AVATAR_CATALOG.find(a => a.id === id);
	if (!entry) throw new Error(`unknown avatar id: ${String(id)}`);
	return entry;
}

function fileFor(entry, env) {
	return path.join(avatarsDir(env), `${entry.id}.vrm`);
}

function sha256File(file) {
	const { promise, resolve, reject } = Promise.withResolvers();
	const hash = createHash("sha256");
	fs.createReadStream(file)
		.on("data", chunk => hash.update(chunk))
		.on("end", () => resolve(hash.digest("hex")))
		.on("error", reject);
	return promise;
}

/** Catalog with install state; an installed file must still match its pinned size and hash. */
export async function listAvatars(env = process.env) {
	return Promise.all(
		AVATAR_CATALOG.map(async entry => {
			const file = fileFor(entry, env);
			let installed = false;
			try {
				const stat = await fsp.stat(file);
				installed = stat.size === entry.bytes && (await sha256File(file)) === entry.sha256;
			} catch {
				installed = false;
			}
			const { url: _url, ...info } = entry;
			return { ...info, installed, path: installed ? file : null };
		}),
	);
}

/**
 * Downloads one catalog avatar to a temp file while hashing, verifies size and SHA-256, then renames into place.
 * `fetchImpl` is injectable for tests. Returns { path }.
 */
export async function downloadAvatar(id, { env = process.env, fetchImpl = fetch, onProgress, signal } = {}) {
	const entry = entryFor(id);
	const dir = avatarsDir(env);
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	const target = fileFor(entry, env);
	const tmp = `${target}.${process.pid}.${Date.now()}.part`;
	const response = await fetchImpl(entry.url, { redirect: "follow", signal });
	if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
	const hash = createHash("sha256");
	const out = fs.createWriteStream(tmp, { mode: 0o644 });
	let received = 0;
	try {
		for await (const chunk of response.body) {
			received += chunk.byteLength;
			if (received > MAX_BYTES || received > entry.bytes) throw new Error("download larger than the pinned size");
			hash.update(chunk);
			if (!out.write(chunk)) {
				const { promise, resolve } = Promise.withResolvers();
				out.once("drain", resolve);
				await promise;
			}
			onProgress?.({ id: entry.id, received, total: entry.bytes });
		}
		const { promise: closed, resolve: onClose, reject: onCloseError } = Promise.withResolvers();
		out.end(() => onClose());
		out.once("error", onCloseError);
		await closed;
		const digest = hash.digest("hex");
		if (received !== entry.bytes || digest !== entry.sha256) {
			throw new Error(`integrity check failed for ${entry.id}: ${received} bytes, sha256 ${digest}`);
		}
		await fsp.rename(tmp, target);
		return { path: target };
	} catch (err) {
		out.destroy();
		await fsp.rm(tmp, { force: true });
		throw err;
	}
}
