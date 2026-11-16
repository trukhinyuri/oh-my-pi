import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

// The override lets the same fixture discriminate an unmodified tree from the
// proposal without changing either tree or importing native/index.js.
const repo = process.env.NATIVE_GENERATION_REPO || path.resolve(import.meta.dir, "../../..");
const nativeSource = path.join(repo, "packages/natives/native");
const loader = await import(path.join(nativeSource, "loader-state.js"));
const { embeddedAddonFiles } = await import(path.join(repo, "packages/natives/scripts/embed-native.ts"));
const { default: packageJson } = await import(path.join(repo, "packages/natives/package.json"));
const version = packageJson.version;
type AddonFile = { variant: "default" | "modern" | "baseline"; filename: string; size: number; zstdPath: string };
type Manifest = { platformTag: string; version: string; files: AddonFile[] };

async function emit(root: string, name: string, bytes: string): Promise<Manifest> {
	const nativeDir = path.join(root, name, "native");
	const outDir = path.join(root, name, "embedded");
	await fsp.mkdir(nativeDir, { recursive: true });
	await fsp.mkdir(outDir);
	const tag = `${process.platform}-${process.arch}`;
	const suffix = process.arch === "x64" ? "-baseline" : "";
	await fsp.writeFile(path.join(nativeDir, `pi_natives.${tag}${suffix}.node`), bytes);
	const overrides = await embeddedAddonFiles({ platform: process.platform, arch: process.arch, nativeDir, version });
	for (const [filename, contents] of Object.entries(overrides)) {
		await Bun.write(path.join(outDir, path.basename(filename)), contents as string | Uint8Array);
	}
	return (await import(path.join(outDir, "embedded-addon.js"))).embeddedAddon;
}

function payload(marker: string): string {
	return `fixture-${marker}-PI_NATIVES_VERSION_STAMP:${version}\0`;
}

async function fixture(body: (root: string, cache: string) => Promise<void>): Promise<void> {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-native-generation-"));
	const cache = path.join(root, "cache", version);
	try {
		await fsp.mkdir(cache, { recursive: true });
		await body(root, cache);
	} finally {
		await fsp.rm(root, { recursive: true, force: true });
	}
}

describe("native generation cache", () => {
	it("isolates different same-size same-version embedded payloads", async () => {
		await fixture(async (root, cache) => {
			const bytesA = payload("A");
			const bytesB = payload("B");
			expect(Buffer.byteLength(bytesA)).toBe(Buffer.byteLength(bytesB));
			const a = await emit(root, "a", bytesA);
			const b = await emit(root, "b", bytesB);
			expect(a.version).toBe(b.version);
			loader.extractEmbeddedAddons({ files: a.files, targetDir: cache });
			const pathA = path.join(cache, a.files[0].filename);
			const openA = await fsp.open(pathA, "r");
			try {
				loader.extractEmbeddedAddons({ files: b.files, targetDir: cache });
				const pathB = path.join(cache, b.files[0].filename);
				// Old code returns A here: its size-only hit suppresses B's extraction.
				expect(await fsp.readFile(pathB, "utf8")).toBe(bytesB);
				expect(pathA).not.toBe(pathB);
				expect(await openA.readFile("utf8")).toBe(bytesA);
				expect(await fsp.readFile(pathA, "utf8")).toBe(bytesA);
				expect(a.files[0].filename).toContain(createHash("sha256").update(bytesA).digest("hex"));
				expect(b.files[0].filename).toContain(createHash("sha256").update(bytesB).digest("hex"));
				// A late old-generation start must neither read B nor replace it.
				expect(loader.extractEmbeddedAddons({ files: a.files, targetDir: cache })).toEqual([]);
				expect(await fsp.readFile(pathB, "utf8")).toBe(bytesB);
			} finally {
				await openA.close();
			}
		});
	});

	it("does not read or rewrite a warm payload and refreshes its activity", async () => {
		await fixture(async (root, cache) => {
			const manifest = await emit(root, "warm", payload("W"));
			loader.extractEmbeddedAddons({ files: manifest.files, targetDir: cache });
			const target = path.join(cache, manifest.files[0].filename);
			const before = await fsp.stat(target);
			await fsp.utimes(target, new Date(0), new Date(0));
			const reads = spyOn(fs, "readFileSync");
			const writes = spyOn(fs, "writeFileSync");
			try {
				const missingFrames = manifest.files.map(file => ({ ...file, zstdPath: path.join(root, "missing.zst") }));
				expect(loader.extractEmbeddedAddons({ files: missingFrames, targetDir: cache })).toEqual([]);
				expect(reads).not.toHaveBeenCalled();
				expect(writes).not.toHaveBeenCalled();
			} finally {
				reads.mockRestore();
				writes.mockRestore();
			}
			const after = await fsp.stat(target);
			expect(after.ino).toBe(before.ino);
			expect(after.mtimeMs).toBeGreaterThan(0);
		});
	});

	it("keeps a readable warm payload when activity timestamps cannot be written", async () => {
		await fixture(async (root, cache) => {
			const bytes = payload("READABLE");
			const manifest = await emit(root, "readable", bytes);
			loader.extractEmbeddedAddons({ files: manifest.files, targetDir: cache });
			const target = path.join(cache, manifest.files[0].filename);
			const before = await fsp.stat(target);
			const touch = spyOn(fs, "utimesSync").mockImplementation(() => {
				throw Object.assign(new Error("read-only filesystem"), { code: "EROFS" });
			});
			try {
				const missingFrames = manifest.files.map(file => ({ ...file, zstdPath: path.join(root, "missing.zst") }));
				loader.prepareNativeVersionDir(cache);
				expect(loader.extractEmbeddedAddons({ files: missingFrames, targetDir: cache })).toEqual([]);
				expect(await fsp.readFile(target, "utf8")).toBe(bytes);
				expect((await fsp.stat(target)).ino).toBe(before.ino);
			} finally {
				touch.mockRestore();
			}
		});
	});

	it("publishes complete bytes during concurrent same-PID fixed-clock extraction", async () => {
		await fixture(async (root, cache) => {
			const bytes = Buffer.from(payload("CONCURRENT"));
			const manifest = await emit(root, "concurrent", bytes.toString());
			const target = path.join(cache, manifest.files[0].filename);
			const sharedGate = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
			const gate = new Int32Array(sharedGate);
			type Outcome = { stage: string; role: number; pid: number; error?: string };
			const workers: Worker[] = [];
			const cancelDeadlines: (() => void)[] = [];
			const release = (slot: number) => {
				Atomics.store(gate, slot, 1);
				Atomics.notify(gate, slot);
			};
			const start = (role: number) => {
				const paused = Promise.withResolvers<Outcome>();
				const done = Promise.withResolvers<Outcome>();
				const worker = new Worker(new URL("./fixtures/embedded-publication-worker.ts", import.meta.url), {
					workerData: {
						role,
						gate: sharedGate,
						files: manifest.files,
						targetDir: cache,
						loaderPath: path.join(nativeSource, "loader-state.js"),
					},
				});
				workers.push(worker);
				const fail = (error: string) => {
					const outcome = { stage: "failed", role, pid: -1, error };
					paused.resolve(outcome);
					done.resolve(outcome);
				};
				// Failure bound only: real worker messages/Atomics drive every
				// transition. No sleep or elapsed-time assertion schedules the race.
				const timer = setTimeout(() => fail(`writer ${role} did not reach its barrier`), 10_000);
				cancelDeadlines.push(() => clearTimeout(timer));
				worker.on("message", (outcome: Outcome) => {
					if (outcome.stage === "paused") paused.resolve(outcome);
					else if (outcome.stage === "done") {
						done.resolve(outcome);
						if (outcome.error) fail(outcome.error);
					}
				});
				worker.once("error", error => fail(String(error)));
				worker.once("exit", code => {
					clearTimeout(timer);
					fail(`writer ${role} exited before a required outcome (code ${code})`);
				});
				return { paused: paused.promise, done: done.promise };
			};
			let opened: number | undefined;
			try {
				const first = start(1);
				const firstPause = await first.paused;
				expect(firstPause.error).toBeUndefined();
				expect(firstPause.pid).toBe(process.pid);
				const second = start(2);
				const secondPause = await second.paused;
				expect(secondPause.error).toBeUndefined();
				expect(secondPause.pid).toBe(firstPause.pid);
				// Writer 2 has truncated and half-written its actual temporary
				// inode. Publish writer 1 while writer 2 remains behind its gate.
				release(0);
				expect((await first.done).error).toBeUndefined();
				opened = fs.openSync(target, "r");
				expect(await fsp.readFile(target)).toEqual(bytes);
				release(1);
				expect((await second.done).error).toBeUndefined();
				const heldBytes = Buffer.alloc(bytes.length);
				expect(fs.readSync(opened, heldBytes, 0, heldBytes.length, 0)).toBe(bytes.length);
				expect(heldBytes).toEqual(bytes);
				expect(await fsp.readFile(target)).toEqual(bytes);
			} finally {
				release(0);
				release(1);
				if (opened !== undefined) fs.closeSync(opened);
				for (const cancel of cancelDeadlines) cancel();
				await Promise.all(workers.map(worker => worker.terminate()));
			}
		});
	}, 30_000);

	it("pins the real loader context to its manifest rather than legacy candidates", async () => {
		await fixture(async (root, cache) => {
			const manifest = await emit(root, "context", payload("C"));
			const moduleDir = path.join(root, "module", "native");
			await fsp.mkdir(moduleDir, { recursive: true });
			for (const file of ["loader-state.js", "version-sentinel.js"]) {
				await fsp.copyFile(path.join(nativeSource, file), path.join(moduleDir, file));
			}
			await fsp.writeFile(
				path.join(moduleDir, "embedded-addon.js"),
				`export const embeddedAddon = ${JSON.stringify(manifest)};\n`,
			);
			await fsp.writeFile(path.join(moduleDir, "..", "package.json"), JSON.stringify({ type: "module", version }));
			// Dynamic module boundary: each test gets its own generated manifest.
			const scopedLoader = await import(path.join(moduleDir, "loader-state.js"));
			const oldDir = process.env.PI_NATIVES_DIR;
			const oldVariant = process.env.PI_NATIVE_VARIANT;
			try {
				process.env.PI_NATIVES_DIR = path.dirname(cache);
				process.env.PI_NATIVE_VARIANT = "baseline";
				const ctx = scopedLoader.initLoaderContext();
				expect(ctx.candidates).toEqual(manifest.files.map(file => path.join(cache, file.filename)));
			} finally {
				if (oldDir === undefined) delete process.env.PI_NATIVES_DIR;
				else process.env.PI_NATIVES_DIR = oldDir;
				if (oldVariant === undefined) delete process.env.PI_NATIVE_VARIANT;
				else process.env.PI_NATIVE_VARIANT = oldVariant;
			}
		});
	});

	it("keeps x64 fallback inside the current manifest", () => {
		const modern: AddonFile = {
			variant: "modern",
			filename: `pi_natives.linux-x64-modern.${"a".repeat(64)}.node`,
			size: 1,
			zstdPath: "modern.zst",
		};
		const baseline: AddonFile = {
			variant: "baseline",
			filename: `pi_natives.linux-x64-baseline.${"b".repeat(64)}.node`,
			size: 1,
			zstdPath: "baseline.zst",
		};
		expect(loader.selectEmbeddedAddonFiles({ files: [baseline, modern], arch: "x64", variant: "modern" })).toEqual([
			modern,
			baseline,
		]);
		expect(loader.selectEmbeddedAddonFiles({ files: [baseline, modern], arch: "x64", variant: "baseline" })).toEqual([
			baseline,
		]);
		expect(loader.selectEmbeddedAddonFiles({ files: [baseline], arch: "x64", variant: "modern" })).toEqual([
			baseline,
		]);
		expect(loader.selectEmbeddedAddonFiles({ files: [modern], arch: "x64", variant: "baseline" })).toEqual([]);
	});

	it("reclaims inactive generations and abandoned writes while preserving fresh and legacy entries", async () => {
		await fixture(async (root, cache) => {
			const current = await emit(root, "current", payload("N"));
			const old = await emit(root, "old", payload("O"));
			const fresh = await emit(root, "fresh", payload("F"));
			for (const manifest of [current, old, fresh])
				loader.extractEmbeddedAddons({ files: manifest.files, targetDir: cache });
			const currentPath = path.join(cache, current.files[0].filename);
			const oldPath = path.join(cache, old.files[0].filename);
			const freshPath = path.join(cache, fresh.files[0].filename);
			await fsp.utimes(currentPath, new Date(0), new Date(0));
			await fsp.utimes(oldPath, new Date(0), new Date(0));
			const abandoned = await fsp.mkdtemp(`${oldPath}.tmp.`);
			await fsp.writeFile(path.join(abandoned, "addon.node"), "unfinished");
			await fsp.utimes(abandoned, new Date(0), new Date(0));
			const activeTemp = await fsp.mkdtemp(`${freshPath}.tmp.`);
			const legacy = path.join(cache, "pi_natives.linux-arm64.node");
			await fsp.writeFile(legacy, "legacy");
			await fsp.writeFile(path.join(cache, "unrelated.txt"), "keep");
			const removed = loader.cleanupStaleEmbeddedAddons({ versionedDir: cache, files: current.files });
			expect(removed.sort()).toEqual([oldPath, abandoned].sort());
			for (const kept of [currentPath, freshPath, activeTemp, legacy, path.join(cache, "unrelated.txt")]) {
				expect(fs.existsSync(kept)).toBe(true);
			}
		});
	});

	it("defers locked-file cleanup and retries without aborting a successful load", async () => {
		await fixture(async (root, cache) => {
			const old = await emit(root, "locked", payload("L"));
			loader.extractEmbeddedAddons({ files: old.files, targetDir: cache });
			const target = path.join(cache, old.files[0].filename);
			await fsp.utimes(target, new Date(0), new Date(0));
			const unlink = spyOn(fs, "unlinkSync").mockImplementation(() => {
				throw Object.assign(new Error("locked"), { code: "EBUSY" });
			});
			try {
				expect(loader.cleanupStaleEmbeddedAddons({ versionedDir: cache, files: [] })).toEqual([]);
				expect(fs.existsSync(target)).toBe(true);
			} finally {
				unlink.mockRestore();
			}
			expect(loader.cleanupStaleEmbeddedAddons({ versionedDir: cache, files: [] })).toEqual([target]);
		});
	});
});
