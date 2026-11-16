import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { FileType } from "@oh-my-pi/pi-natives";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { GlobTool } from "../../src/tools/glob";
import type { GlobToolDetails } from "@oh-my-pi/pi-tui/tools/glob";
import { findUniqueWorkspaceSuffixWithGlobForTest } from "../../src/tools/path-utils";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { formatOutputNotice, type OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";

function createSession(cwd = process.cwd()): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

const ROOT_SEARCH_ERROR = "Searching from root directory '/' is not allowed";

async function expectRootSearchRejected(searchPath: string): Promise<void> {
	const tool = new GlobTool(createSession());
	let thrown: unknown;
	try {
		await tool.execute("glob-root-regression", { path: searchPath });
	} catch (error) {
		thrown = error;
	}

	if (!(thrown instanceof Error)) {
		throw new Error(`Expected glob path ${JSON.stringify(searchPath)} to reject`);
	}

	expect(thrown).toBeInstanceOf(ToolError);
	expect(thrown.message).toBe(ROOT_SEARCH_ERROR);
}

describe("GlobTool.execute", () => {
	test.each(["/", "//"])("rejects bare root search path %s", async searchPath => {
		await expectRootSearchRejected(searchPath);
	});

	test("rejects a caller abort during preparation without launching a native scan", async () => {
		const controller = new AbortController();
		const statStarted = Promise.withResolvers<void>();
		const releaseStat = Promise.withResolvers<void>();
		const statSettled = Promise.withResolvers<void>();
		let nativeStarted = false;
		const tool = new GlobTool(createSession(), {
			stat: async () => {
				statStarted.resolve();
				try {
					await releaseStat.promise;
					throw new Error("Released blocked stat");
				} finally {
					statSettled.resolve();
				}
			},
			nativeGlob: async () => {
				nativeStarted = true;
				return { matches: [], totalMatches: 0 };
			},
		});
		const execution = tool.execute("glob-preparation-abort", { path: "." }, controller.signal);

		await statStarted.promise;
		try {
			controller.abort();
			await expect(execution).rejects.toThrow("Aborted");
			expect(nativeStarted).toBe(false);
		} finally {
			releaseStat.resolve();
			await statSettled.promise;
		}
		expect(nativeStarted).toBe(false);
	});

	test("does not finish a timeout until the native scan has stopped", async () => {
		const started = Promise.withResolvers<void>();
		const timeoutObserved = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let nativeSettled = false;
		const tool = new GlobTool(createSession(), {
			timeoutMs: 100,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) {
					started.resolve();
					timeoutObserved.resolve();
					throw new Error("Missing native cancellation signal");
				}
				const nativeSignal = options.signal;
				nativeSignal.addEventListener("abort", () => timeoutObserved.resolve(), { once: true });
				started.resolve();
				await timeoutObserved.promise;
				await release.promise;
				nativeSettled = true;
				throw new Error("GenericFailure, Aborted: Timeout");
			},
		});

		const execution = tool.execute("glob-timeout-cleanup", { path: "." });
		let executionSettled = false;
		void execution.then(
			() => {
				executionSettled = true;
			},
			() => {
				executionSettled = true;
			},
		);
		await started.promise;
		await timeoutObserved.promise;
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(executionSettled).toBe(false);

		release.resolve();
		const result = await execution;

		expect(nativeSettled).toBe(true);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Glob timed out after 0.1s");
	});

	test("waits for every native scan to settle before rejecting an abort", async () => {
		const controller = new AbortController();
		const allStarted = Promise.withResolvers<void>();
		const allAborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let startedCount = 0;
		let abortedCount = 0;
		let settledCount = 0;
		const tool = new GlobTool(createSession(), {
			timeoutMs: 5000,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) throw new Error("Missing native cancellation signal");
				const nativeSignal = options.signal;
				const abortObserved = Promise.withResolvers<void>();
				nativeSignal.addEventListener(
					"abort",
					() => {
						abortedCount += 1;
						if (abortedCount === 2) allAborted.resolve();
						abortObserved.resolve();
					},
					{ once: true },
				);
				startedCount += 1;
				if (startedCount === 2) allStarted.resolve();
				await abortObserved.promise;
				await release.promise;
				settledCount += 1;
				throw new Error("GenericFailure, Aborted: Signal");
			},
		});
		const execution = tool.execute(
			"glob-abort-cleanup",
			{ path: `.; ${path.dirname(process.cwd())}` },
			controller.signal,
		);
		let executionSettled = false;
		void execution.then(
			() => {
				executionSettled = true;
			},
			() => {
				executionSettled = true;
			},
		);

		await allStarted.promise;
		controller.abort();
		await allAborted.promise;
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(executionSettled).toBe(false);

		release.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
		expect(settledCount).toBe(2);
	});
	test("suffix recovery rejects a caller abort after native completion", async () => {
		const controller = new AbortController();
		const nativeCompleted = Promise.withResolvers<void>();
		const releaseResult = Promise.withResolvers<void>();
		const execution = findUniqueWorkspaceSuffixWithGlobForTest(
			"target.ts",
			"/workspace",
			controller.signal,
			async () => {
				nativeCompleted.resolve();
				await releaseResult.promise;
				return {
					matches: [{ path: "nested/target.ts", fileType: FileType.File }],
					totalMatches: 1,
				};
			},
		);

		await nativeCompleted.promise;
		controller.abort();
		releaseResult.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
	});
});

describe("suffix recovery walk boundaries", () => {
	test.each([
		["absolute", "/missing/file.ts", os.tmpdir()],
		["Windows absolute", "C:\\missing\\file.ts", os.tmpdir()],
		["home authored", "~/x", os.tmpdir()],
		["home root", "file.ts", os.homedir()],
		["filesystem root", "file.ts", path.parse(process.cwd()).root],
	])("does not glob for %s", async (_name, authoredPath, cwd) => {
		const globImpl = vi.fn(async () => ({ matches: [], totalMatches: 0 }));
		expect(await findUniqueWorkspaceSuffixWithGlobForTest(authoredPath, cwd, undefined, globImpl)).toBeNull();
		expect(globImpl).not.toHaveBeenCalled();
	});

	test("still resolves a relative suffix in a project", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "suffix-project-"));
		try {
			const globImpl = vi.fn(async () => ({
				matches: [{ path: "nested/file.ts", fileType: FileType.File }],
				totalMatches: 1,
			}));
			expect(await findUniqueWorkspaceSuffixWithGlobForTest("file.ts", cwd, undefined, globImpl)).toEqual({
				absolutePath: path.join(cwd, "nested/file.ts"),
				displayPath: "nested/file.ts",
			});
			expect(globImpl).toHaveBeenCalledTimes(1);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("GlobTool hard-cap limit notice", () => {
	const files230 = Array.from({ length: 230 }, (_, i) => `file-${String(i).padStart(3, "0")}.txt`);

	function globToolWith(files: string[]): GlobTool {
		return new GlobTool(createSession(), {
			nativeGlob: async () => ({
				matches: files.map(file => ({ path: file, mtime: 0, fileType: FileType.File })),
				totalMatches: files.length,
			}),
		});
	}

	type GlobExecuteResult = Awaited<ReturnType<GlobTool["execute"]>>;

	function textOf(result: GlobExecuteResult): string {
		const first = result.content[0];
		return first?.type === "text" && first.text !== undefined ? first.text : "";
	}

	function limitNotice(result: GlobExecuteResult): string {
		return formatOutputNotice((result.details as { meta?: OutputMeta } | undefined)?.meta);
	}

	test("discloses a clamped request and never advises a value that clamps back", async () => {
		const result = await globToolWith(files230).execute("glob-clamp-notice", {
			path: ".",
			limit: 1000,
			gitignore: false,
		});

		expect(textOf(result)).toContain("Requested limit 1000 clamped to the max of 200");
		expect(limitNotice(result)).toContain("200 results limit reached");
		expect(limitNotice(result)).not.toContain("Use limit=");
	});

	test("the default limit sitting on the cap keeps the reached notice without doomed advice", async () => {
		const result = await globToolWith(files230).execute("glob-cap-default", { path: ".", gitignore: false });

		expect(textOf(result)).not.toContain("clamped");
		expect(limitNotice(result)).toContain("200 results limit reached");
		expect(limitNotice(result)).not.toContain("Use limit=");
	});

	test("below the cap the doubled suggestion is capped at the hard limit and stays usable", async () => {
		const result = await globToolWith(files230).execute("glob-below-cap", { path: ".", limit: 50, gitignore: false });

		expect(limitNotice(result)).toContain(
			"[50 results limit reached. Use limit=100 for more, or offset=0 to page every match in path order]",
		);
	});

	test("at the hard cap the notice names the paging call, and its pages hold every match once", async () => {
		// 230 matches against a 200 cap: before `offset`, the last 30 could not be
		// listed by any call. The newest-first page names the path-ordered list.
		const tool = globToolWith(files230);
		const newest = await tool.execute("glob-cap-newest", { path: ".", gitignore: false });
		expect(limitNotice(newest)).toContain(
			"[200 results limit reached. Use offset=0 to page every match in path order]",
		);

		const first = await tool.execute("glob-cap-page-1", { path: ".", offset: 0, gitignore: false });
		expect(limitNotice(first)).toContain("[200 results limit reached. Use offset=200 for the next page]");
		const second = await tool.execute("glob-cap-page-2", { path: ".", offset: 200, gitignore: false });

		expect(second.details?.fileCount).toBe(30);
		expect(limitNotice(second)).toBe("");
		expect([...(first.details?.files ?? []), ...(second.details?.files ?? [])]).toEqual(files230);
	});

	test("an offset past the last match says so instead of claiming nothing matches", async () => {
		const result = await globToolWith(files230).execute("glob-offset-past-end", {
			path: ".",
			offset: 500,
			gitignore: false,
		});

		expect(textOf(result)).toBe("No more results: offset=500 is past the last match (230 total)");
	});

	test("rejects a negative offset", async () => {
		await expect(
			globToolWith(files230).execute("glob-negative-offset", { path: ".", offset: -1, gitignore: false }),
		).rejects.toThrow("Offset must be a non-negative whole number");
	});

	test("a path-ordered page asks the scan for no more than it needs, and paging stops at a stated ceiling", async () => {
		// Offset paging used to read every match of the scan into memory, send a
		// second copy through the progress preview and sort the lot: unbounded
		// on a large tree. The scan now returns `offset + limit + 1` matches in
		// path order, and `offset + limit` may not pass 100000.
		const universe = Array.from({ length: 150_000 }, (_, i) => `tree/file-${String(i).padStart(6, "0")}.txt`);
		const received: number[] = [];
		const previews: number[] = [];
		const tool = new GlobTool(createSession(), {
			nativeGlob: async (options, onMatch) => {
				const matches = universe
					.slice(0, options.maxResults ?? universe.length)
					.map(file => ({ path: file, mtime: 0, fileType: FileType.File }));
				for (const match of matches) onMatch?.(null, match);
				received.push(matches.length);
				return { matches, totalMatches: matches.length };
			},
		});
		const onUpdate = (update: { details?: GlobToolDetails }) => {
			previews.push(update.details?.fileCount ?? 0);
		};

		const middle = await tool.execute(
			"glob-bounded-middle",
			{ path: ".", offset: 5000, gitignore: false },
			undefined,
			onUpdate,
		);
		expect(received).toEqual([5201]);
		expect(middle.details?.files?.[0]).toBe("tree/file-005000.txt");
		expect(middle.details?.meta?.limits?.resultLimit?.nextOffset).toBe(5200);

		const last = await tool.execute(
			"glob-bounded-last",
			{ path: ".", offset: 99_800, gitignore: false },
			undefined,
			onUpdate,
		);
		expect(received).toEqual([5201, 100_001]);
		expect(last.details?.files?.at(-1)).toBe("tree/file-099999.txt");
		expect(last.details?.meta?.limits?.resultLimit?.nextOffset).toBeUndefined();
		expect(textOf(last)).toContain(
			"Path-ordered paging ends at 100000 matches and more exist; narrow the path or pattern",
		);
		expect(previews).toEqual([]);

		await expect(tool.execute("glob-bounded-over", { path: ".", offset: 99_801, gitignore: false })).rejects.toThrow(
			"offset pages the first 100000 matches in path order; offset=99801 with limit=200 goes past that",
		);
		expect(received).toHaveLength(2);
	});
});

describe("GlobTool pagination over a real directory", () => {
	type GlobExecuteResult = AgentToolResult<GlobToolDetails>;

	function nextOffset(result: GlobExecuteResult): number | undefined {
		return result.details?.meta?.limits?.resultLimit?.nextOffset;
	}

	test("following the offset in each limit notice lists every match exactly once", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "glob-pages-"));
		try {
			const names = Array.from({ length: 25 }, (_, i) => `page-${String(i).padStart(2, "0")}.txt`);
			for (const name of names) fs.writeFileSync(path.join(cwd, name), "");
			const tool = new GlobTool(createSession(cwd));

			const collected: string[] = [];
			let offset: number | undefined = 0;
			let calls = 0;
			while (offset !== undefined && calls < 10) {
				const result: GlobExecuteResult = await tool.execute(`glob-page-${calls}`, {
					path: "*.txt",
					limit: 10,
					offset,
				});
				collected.push(...(result.details?.files ?? []));
				offset = nextOffset(result);
				calls += 1;
			}

			expect(calls).toBe(3);
			expect(collected).toHaveLength(25);
			expect([...collected].sort()).toEqual(names);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a file modified between two pages is still returned exactly once", async () => {
		// Pages used to be cut from a newest-first ranking recomputed per call: a
		// file touched after page 1 jumped to the front, so one entry repeated and
		// the touched file never appeared.
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "glob-touched-"));
		try {
			const names = Array.from({ length: 25 }, (_, i) => `rank-${String(i).padStart(2, "0")}.txt`);
			const base = Date.now() / 1000 - 10_000;
			names.forEach((name, i) => {
				fs.writeFileSync(path.join(cwd, name), "");
				// rank-00 is the newest, rank-24 the oldest.
				fs.utimesSync(path.join(cwd, name), base - i * 60, base - i * 60);
			});
			const tool = new GlobTool(createSession(cwd));

			const first: GlobExecuteResult = await tool.execute("glob-touched-1", { path: "*.txt", limit: 10, offset: 0 });
			// A file that belongs to a later page becomes the newest of all.
			const touched = Date.now() / 1000;
			fs.utimesSync(path.join(cwd, "rank-15.txt"), touched, touched);
			const second: GlobExecuteResult = await tool.execute("glob-touched-2", {
				path: "*.txt",
				limit: 10,
				offset: nextOffset(first),
			});
			const third: GlobExecuteResult = await tool.execute("glob-touched-3", {
				path: "*.txt",
				limit: 10,
				offset: nextOffset(second),
			});

			const collected = [first, second, third].flatMap(result => result.details?.files ?? []);
			expect(collected).toEqual(names);
			expect(nextOffset(third)).toBeUndefined();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("an offset the native 32-bit count cannot hold is refused, not answered as an empty search", async () => {
		// offset + limit + 1 used to go to the native scan as a 32-bit count: at
		// 2^32 it wrapped to 0 and the call answered "No files found".
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "glob-offset-bound-"));
		try {
			for (let i = 0; i < 30; i += 1) fs.writeFileSync(path.join(cwd, `bound-${i}.txt`), "");
			const tool = new GlobTool(createSession(cwd));

			for (const offset of [2 ** 32 - 11, 2 ** 32]) {
				await expect(tool.execute("glob-offset-wrap", { path: "*.txt", limit: 10, offset })).rejects.toThrow(
					"offset pages the first 100000 matches in path order",
				);
			}
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a scan that timed out names no next offset and says the listing is partial", async () => {
		// One root finishes, the other hits the deadline. The partial list used
		// to be paged like a complete one: its "next offset" pointed into a list
		// the next call would not reproduce.
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "glob-offset-timeout-"));
		try {
			fs.mkdirSync(path.join(cwd, "done"));
			fs.mkdirSync(path.join(cwd, "slow"));
			const tool = new GlobTool(createSession(cwd), {
				timeoutMs: 100,
				nativeGlob: async (options, onMatch) => {
					if (options.path.endsWith("slow")) throw new Error("GenericFailure, Aborted: Timeout");
					const matches = Array.from({ length: 300 }, (_, i) => ({
						path: `f-${String(i).padStart(3, "0")}.txt`,
						mtime: 0,
						fileType: FileType.File,
					}));
					for (const match of matches) onMatch?.(null, match);
					return { matches, totalMatches: matches.length };
				},
			});

			const result: GlobExecuteResult = await tool.execute("glob-offset-timeout", {
				path: "done/*.txt;slow/*.txt",
				offset: 0,
			});

			expect(result.details?.timedOut).toBe(true);
			expect(result.details?.fileCount).toBe(200);
			expect(result.details?.meta?.limits?.resultLimit).toBeUndefined();
			const first = result.content[0];
			expect(first?.type === "text" ? first.text : "").toContain(
				"results are incomplete, scope to a deeper directory instead of retrying blindly. Offset paging needs a complete scan, so no next page is named: narrow the path or pattern and page again.",
			);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a result set that exactly fills the limit is not reported as cut", async () => {
		// The native scan used to be asked for exactly `limit` matches, so a full
		// page was indistinguishable from a cut one and always raised the notice.
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "glob-exact-"));
		try {
			for (let i = 0; i < 10; i += 1) fs.writeFileSync(path.join(cwd, `fit-${i}.txt`), "");
			const result = await new GlobTool(createSession(cwd)).execute("glob-exact-fit", {
				path: "*.txt",
				limit: 10,
			});

			expect(result.details?.fileCount).toBe(10);
			expect(result.details?.truncated).toBe(false);
			expect(result.details?.meta?.limits).toBeUndefined();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("GlobTool custom backend contract", () => {
	type GlobExecuteResult = AgentToolResult<GlobToolDetails>;

	function detailsOf(result: GlobExecuteResult): GlobToolDetails {
		return result.details ?? {};
	}

	function textOf(result: GlobExecuteResult): string {
		const first = result.content[0];
		return first?.type === "text" && first.text !== undefined ? first.text : "";
	}

	test("stops reporting at the tool deadline when a custom backend never settles", async () => {
		// A custom backend is third-party code that can hang forever. Before the
		// deadline was applied to this branch, execute() simply awaited it, so the
		// call never returned at all: the test failed by timing out, not by
		// asserting.
		let receivedSignal: AbortSignal | undefined;
		const tool = new GlobTool(createSession(), {
			timeoutMs: 200,
			operations: {
				exists: () => true,
				glob: (_pattern, _cwd, options) => {
					receivedSignal = options.signal;
					return Promise.withResolvers<string[]>().promise;
				},
			},
		});

		const started = Date.now();
		const result = await tool.execute("glob-custom-deadline", { path: "src/**/*.ts" });
		const elapsed = Date.now() - started;

		// The point is that it returned at the deadline rather than running on:
		// before the fix this never resolved and the harness killed the test at
		// 5s. The bound is loose enough to survive a loaded CI box.
		expect(elapsed).toBeLessThan(3000);
		expect(receivedSignal?.aborted).toBe(true);
		expect(detailsOf(result).timedOut).toBe(true);
		expect(textOf(result)).toContain("timed out");
		// A zero-match scan that died mid-walk is not proof of absence.
		expect(textOf(result)).not.toContain("No files found");
	});

	test("reports a timeout, not a missing path, when the deadline expires during exists()", async () => {
		// exists() is the first call a custom backend sees, so a backend that is
		// slow to answer (a cold SSH round trip, say) burns the whole deadline
		// before any match is looked for. The old `false` fallback for the
		// un-answered call then read as "the root does not exist" and the
		// single-root path threw `Path not found: <root>`, telling the model the
		// directory is gone when in fact the scan simply ran out of time.
		const tool = new GlobTool(createSession(), {
			timeoutMs: 100,
			operations: {
				exists: () => Promise.withResolvers<boolean>().promise,
				glob: () => ["src/kept.ts"],
			},
		});

		let thrown: unknown;
		let result: GlobExecuteResult | undefined;
		try {
			result = await tool.execute("glob-custom-exists-deadline", { path: "src/**/*.ts" });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeUndefined();
		expect(detailsOf(result as GlobExecuteResult).timedOut).toBe(true);
		expect(textOf(result as GlobExecuteResult)).toContain("timed out");
		expect(textOf(result as GlobExecuteResult)).not.toContain("No files found");
	});

	test("applies the caller's hidden and gitignore policy through the backend options", async () => {
		// Asserted on what the caller ends up seeing, never on the bag the backend
		// was handed: a backend that read a missing field as its own default left
		// the previous version of this test green whether or not the tool
		// forwarded anything. Both flags are read here the way a remote delegate
		// must read a decision rather than a preference, so a field that never
		// arrives (undefined) is visibly not the `false` the caller asked for.
		// The corpus is small enough that the result cap cannot trim the evidence.
		const corpus = [
			...Array.from({ length: 3 }, (_, i) => `src/.hidden-${i}.ts`),
			...Array.from({ length: 3 }, (_, i) => `src/gitignored-${i}.ts`),
			...Array.from({ length: 3 }, (_, i) => `src/plain-${i}.ts`),
		];
		const tool = new GlobTool(createSession(), {
			operations: {
				exists: () => true,
				glob: (_pattern, _cwd, options) => {
					let visible = corpus;
					if (options.hidden === false) visible = visible.filter(p => !p.includes("/."));
					if (options.gitignore !== false) visible = visible.filter(p => !p.includes("gitignored-"));
					return visible;
				},
			},
		});

		const result = await tool.execute("glob-custom-policy-flags", {
			path: "src/**/*.ts",
			hidden: false,
			gitignore: false,
		});

		const text = textOf(result);
		// `hidden: false` reached the backend, so no dotfile came back.
		expect(text).not.toContain(".hidden-");
		// `gitignore: false` reached the backend, so the ignored sources did.
		expect(text).toContain("gitignored-");
		expect(detailsOf(result).fileCount).toBe(6);
	});

	test("applies the caller's result limit inside the custom backend", async () => {
		// `fileCount` alone cannot pin this: the tool re-caps the returned array at
		// its own limit, so a backend that ignored `options.limit` still reports
		// seven. What differs is *which* seven, so the backend slices from the end
		// and the assertions name the boundary entries.
		const corpus = Array.from({ length: 20 }, (_, i) => `src/file-${String(i).padStart(2, "0")}.ts`);
		const tool = new GlobTool(createSession(), {
			operations: {
				exists: () => true,
				glob: (_pattern, _cwd, options) => corpus.slice(-options.limit),
			},
		});

		const result = await tool.execute("glob-custom-policy-limit", {
			path: "src/**/*.ts",
			limit: 7,
		});

		const text = textOf(result);
		// The newest seven, which only happens if the backend sliced to the limit
		// it was handed; the tool's own cap would have kept the oldest seven.
		expect(text).toContain("file-19.ts");
		expect(text).not.toContain("file-06.ts");
		expect(detailsOf(result).fileCount).toBe(7);
	});
});
