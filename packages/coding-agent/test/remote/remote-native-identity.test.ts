import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { BigIntStats, PathLike, StatOptions } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { syncLocalBinaryToRemote as SyncLocalBinaryToRemote } from "../../src/cli/remote-cli";
import * as connectionManager from "../../src/ssh/connection-manager";
import * as workerClient from "../../src/subprocess/worker-client";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";

type Sync = typeof SyncLocalBinaryToRemote;
const realOpen = fs.open;
const realStat = fs.stat;
const host = { name: "native-identity-fixture", host: "native-identity-fixture" };
const options = { version: "18.17.0", platformTag: "linux-arm64" };
let moduleSequence = 0;

describe("remote sync executable identity", () => {
	let root: string;
	let remoteHome: string;
	let launchPath: string;
	let fallbackPath: string;
	let cachedAddon: string;
	let handles: fs.FileHandle[];
	let savedNatives: string | undefined;
	let savedMarker: PropertyDescriptor | undefined;
	let savedPlatform: PropertyDescriptor;
	let savedArgv0: PropertyDescriptor;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-remote-identity-"));
		remoteHome = path.join(root, "remote");
		launchPath = path.join(root, "launched-omp");
		fallbackPath = path.join(root, "fallback-omp");
		cachedAddon = path.join(root, "natives", options.version, "pi_natives.linux-arm64.node");
		handles = [];
		savedNatives = process.env.PI_NATIVES_DIR;
		savedMarker = Object.getOwnPropertyDescriptor(globalThis, "PI_EMBEDDED_NATIVE");
		savedPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
		savedArgv0 = Object.getOwnPropertyDescriptor(process, "argv0")!;
		Object.defineProperty(process, "platform", { ...savedPlatform, value: "linux" });
		Object.defineProperty(process, "argv0", { ...savedArgv0, value: launchPath });
		Object.defineProperty(globalThis, "PI_EMBEDDED_NATIVE", { configurable: true, value: true });
		process.env.PI_NATIVES_DIR = path.join(root, "natives");
		await fs.mkdir(path.dirname(cachedAddon), { recursive: true });
		await fs.mkdir(remoteHome);
		await fs.writeFile(launchPath, "running embedded image");
		await fs.writeFile(fallbackPath, "selected fallback image");
		await fs.writeFile(cachedAddon, "legacy companion");
		vi.spyOn(workerClient, "resolveExecutablePath").mockReturnValue(fallbackPath);
		fakeSshTransport(() => remoteHome);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		Object.defineProperty(process, "platform", savedPlatform);
		Object.defineProperty(process, "argv0", savedArgv0);
		if (savedMarker) Object.defineProperty(globalThis, "PI_EMBEDDED_NATIVE", savedMarker);
		else Reflect.deleteProperty(globalThis, "PI_EMBEDDED_NATIVE");
		if (savedNatives === undefined) delete process.env.PI_NATIVES_DIR;
		else process.env.PI_NATIVES_DIR = savedNatives;
		for (const handle of handles) await handle.close().catch(() => {});
		await fs.rm(root, { recursive: true, force: true });
	});

	async function loadSync(): Promise<Sync> {
		// Fresh module also exercises the superseded proposal's import-time flag.
		// This fixture never adds a runtime option or test-only export to production.
		const url = new URL("../../src/cli/remote-cli.ts", import.meta.url);
		url.searchParams.set("native-identity-fixture", String(moduleSequence++));
		return (await import(url.href)).syncLocalBinaryToRemote;
	}

	function pinKernelImage(filename = launchPath) {
		return vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
			if (target !== "/proc/self/exe") return realOpen(target, flags, mode);
			const handle = await realOpen(filename, flags, mode);
			handles.push(handle);
			return handle;
		});
	}

	function destination(filename: string): string {
		return path.join(remoteHome, ".omp", "remote-work", "bin", options.version, filename);
	}

	async function expectClosedHandles() {
		for (const handle of handles) await expect(handle.stat()).rejects.toThrow();
	}

	for (const mutation of ["replace", "unlink"] as const) {
		it(`uploads the held image when its original pathname is ${mutation}d after identity capture`, async () => {
			pinKernelImage();
			const replacement = path.join(root, "replacement");
			await fs.writeFile(replacement, "different same-path image");
			vi.spyOn(fs, "stat").mockImplementation((async (target: PathLike, statOptions?: StatOptions) => {
				if (target !== launchPath) return realStat(target, statOptions);
				const captured = await realStat(target, { bigint: true });
				if (mutation === "replace") await fs.rename(replacement, launchPath);
				else await fs.unlink(launchPath);
				return captured;
			}) as typeof fs.stat);
			const sync = await loadSync();
			await sync(host, options);
			expect(await fs.readFile(destination("omp"), "utf8")).toBe("running embedded image");
			await expect(fs.stat(destination("pi_natives.linux-arm64.node"))).rejects.toThrow();
			expect(handles).toHaveLength(1);
			await expectClosedHandles();
		});
	}

	for (const identity of [
		"replaced",
		"unlinked",
		"loader",
		"relative",
		"no-procfs",
		"portable",
		"not-embedded",
		"missing-marker",
	] as const) {
		it(`keeps companion discovery when executable identity is ${identity}`, async () => {
			const kernelImage = path.join(root, "kernel-image");
			await fs.writeFile(kernelImage, "kernel image");
			if (identity === "replaced" || identity === "loader" || identity === "unlinked") pinKernelImage(kernelImage);
			else if (identity === "no-procfs") {
				vi.spyOn(fs, "open").mockImplementation((target, flags, mode) =>
					target === "/proc/self/exe"
						? Promise.reject(new Error("fixture: procfs unavailable"))
						: realOpen(target, flags, mode),
				);
			} else pinKernelImage();
			if (identity === "unlinked") {
				await fs.unlink(launchPath);
			}
			if (identity === "relative") Object.defineProperty(process, "argv0", { ...savedArgv0, value: "./omp" });
			if (identity === "portable") Object.defineProperty(process, "platform", { ...savedPlatform, value: "darwin" });
			if (identity === "not-embedded")
				Object.defineProperty(globalThis, "PI_EMBEDDED_NATIVE", { configurable: true, value: false });
			if (identity === "missing-marker") Reflect.deleteProperty(globalThis, "PI_EMBEDDED_NATIVE");
			const sync = await loadSync();
			await sync(host, options);
			expect(await fs.readFile(destination("omp"), "utf8")).toBe("selected fallback image");
			expect(await fs.readFile(destination("pi_natives.linux-arm64.node"), "utf8")).toBe("legacy companion");
			await expectClosedHandles();
		});
	}

	it("requires both device and inode identity", async () => {
		pinKernelImage();
		vi.spyOn(fs, "stat").mockImplementation((async (target: PathLike, statOptions?: StatOptions) => {
			if (target !== launchPath) return realStat(target, statOptions);
			const original = await realStat(target, { bigint: true });
			return Object.assign(Object.create(Object.getPrototypeOf(original)), original, {
				dev: original.dev + 1n,
			}) as BigIntStats;
		}) as typeof fs.stat);
		const sync = await loadSync();
		await sync(host, options);
		expect(await fs.readFile(destination("omp"), "utf8")).toBe("selected fallback image");
		expect(await fs.readFile(destination("pi_natives.linux-arm64.node"), "utf8")).toBe("legacy companion");
		await expectClosedHandles();
	});

	for (const companion of ["discover", "explicit", "none"] as const) {
		it(`preserves a custom binary with ${companion} companion selection`, async () => {
			const open = pinKernelImage();
			const explicit = path.join(root, "explicit.node");
			await fs.writeFile(explicit, "explicit companion");
			const sync = await loadSync();
			await sync(host, {
				...options,
				localBinaryPath: fallbackPath,
				...(companion === "explicit"
					? { localAddonPath: explicit }
					: companion === "none"
						? { localAddonPath: null }
						: {}),
			});
			expect(await fs.readFile(destination("omp"), "utf8")).toBe("selected fallback image");
			if (companion === "none") await expect(fs.stat(destination("pi_natives.linux-arm64.node"))).rejects.toThrow();
			else
				expect(await fs.readFile(destination("pi_natives.linux-arm64.node"), "utf8")).toBe(
					companion === "explicit" ? "explicit companion" : "legacy companion",
				);
			expect(open).not.toHaveBeenCalled();
		});
	}

	it("honors an explicit companion even for the proven embedded image", async () => {
		pinKernelImage();
		const explicit = path.join(root, "explicit.node");
		await fs.writeFile(explicit, "explicit companion");
		const sync = await loadSync();
		await sync(host, { ...options, localAddonPath: explicit });
		expect(await fs.readFile(destination("omp"), "utf8")).toBe("running embedded image");
		expect(await fs.readFile(destination("pi_natives.linux-arm64.node"), "utf8")).toBe("explicit companion");
		await expectClosedHandles();
	});

	it("closes the owned executable handle when transfer fails", async () => {
		pinKernelImage();
		vi.spyOn(connectionManager, "buildRemoteCommand").mockRejectedValue(new Error("fixture transfer failure"));
		const sync = await loadSync();
		await expect(sync(host, options)).rejects.toThrow("fixture transfer failure");
		expect(handles).toHaveLength(1);
		await expectClosedHandles();
	});
});

it("Bun build substitutes the embedded marker inside typeof without a native compile", async () => {
	for (const embedded of [true, false]) {
		const result = await Bun.build({
			entrypoints: ["native-marker-fixture"],
			target: "bun",
			define: { PI_EMBEDDED_NATIVE: JSON.stringify(embedded) },
			plugins: [
				{
					name: "native-marker-fixture",
					setup(build) {
						build.onResolve({ filter: /native-marker-fixture$/ }, () => ({
							path: "marker.ts",
							namespace: "native-marker-fixture",
						}));
						build.onLoad({ filter: /.*/, namespace: "native-marker-fixture" }, () => ({
							loader: "ts",
							contents:
								'declare const PI_EMBEDDED_NATIVE: boolean; export default typeof PI_EMBEDDED_NATIVE !== "undefined" && PI_EMBEDDED_NATIVE;',
						}));
					},
				},
			],
		});
		expect(result.success).toBe(true);
		const compiled = await result.outputs[0]!.text();
		const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-marker-"));
		try {
			const outputFile = path.join(outputDir, "marker.mjs");
			await fs.writeFile(outputFile, compiled);
			// Execute the generated module; this Bun treats data: imports as assets.
			const loaded = await import(outputFile);
			expect(loaded.default).toBe(embedded);
		} finally {
			await fs.rm(outputDir, { recursive: true, force: true });
		}
	}
});
