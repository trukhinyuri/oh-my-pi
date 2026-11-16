import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import { wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { InternalUrlRouter, LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import {
	registerArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { trySummarize } from "@oh-my-pi/pi-coding-agent/tools/read-summary";
import { peekFile } from "@oh-my-pi/pi-utils/peek-file";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

// Everything read by this suite is generated below a fresh temporary directory.
// No credential stores, actual home files, network requests, or grammar installs.
const DISK = "DUMMY_DISK_ONLY";
const EDITOR = "DUMMY_EDITOR_ONLY";
const summaryText = (marker: string) =>
	Array.from(
		{ length: 24 },
		(_, i) => `export function ${marker}_${i}() {\n const one = 1;\n const two = 2;\n return one + two;\n}\n`,
	).join("\n");
const summarySettings = {
	"read.summarize.enabled": true,
	"read.summarize.minTotalLines": 100,
	"read.summarize.minBodyLines": 1,
	"read.summarize.unfoldUntil": 0,
	"read.summarize.unfoldLimit": 0,
	"edit.mode": "hashline",
};
const notebook = (marker: string) =>
	JSON.stringify({
		nbformat: 4,
		nbformat_minor: 5,
		metadata: {},
		cells: [
			{
				id: "cell",
				cell_type: "code",
				metadata: {},
				execution_count: null,
				outputs: [],
				source: [`print('${marker}')\n`],
			},
		],
	});
const profile = (marker: string) =>
	JSON.stringify({
		nodes: [
			{ id: 1, callFrame: { functionName: "(root)" }, children: [2] },
			{ id: 2, callFrame: { functionName: marker }, hitCount: 1 },
		],
		startTime: 0,
		endTime: 1000,
		samples: [2],
		timeDeltas: [1000],
	});
const sample = (marker: string) =>
	[
		"Analysis of sampling demo (pid 42) every 1 millisecond",
		"Call graph:",
		"    100 Thread_1: main",
		"    + 100 start  (in dyld) + 8  [0x100]",
		`    +   100 ${marker}  (in demo) + 24  [0x200]`,
		"",
		"Binary Images:",
		"",
	].join("\n");
const conflict = (marker: string) => `header\n<<<<<<< ours\n${marker}\n=======\nother\n>>>>>>> theirs\ntail\n`;
const text = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");

function session(cwd: string, bridge?: ClientBridge): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionId: () => "synthetic-read-authority",
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({
			id: crypto.randomUUID(),
			path: path.join(cwd, `spill-${crypto.randomUUID()}.log`),
		}),
		settings: Settings.isolated(summarySettings),
		getClientBridge: bridge ? () => bridge : undefined,
	};
}
function bridgeReturning(content: string) {
	const calls: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { readTextFile: true },
		readTextFile: async params => {
			calls.push(params.path);
			expect(params.line).toBeUndefined();
			expect(params.limit).toBeUndefined();
			return content;
		},
	};
	return { bridge, calls };
}

/** Observe all body/header acquisition APIs used by these readers, without preventing metadata lookup. */
function forbidDiskContent(file: string) {
	const events: string[] = [];
	const same = (value: unknown) =>
		value instanceof URL ? value.href === pathToFileURL(file).href : String(value) === file;
	const denied = (method: string): never => {
		events.push(method);
		throw new Error(`Unexpected local content acquisition: ${method}`);
	};
	const originalRead = fs.readFile;
	const originalOpen = fs.open;
	const originalNodePromisesOpen = nodeFs.promises.open;
	const originalFile = Bun.file.bind(Bun);
	const readSpy = spyOn(fs, "readFile").mockImplementation(((target: unknown, ...rest: unknown[]) => {
		if (same(target)) return denied("fs.readFile");
		return Reflect.apply(originalRead, fs, [target, ...rest]);
	}) as typeof fs.readFile);
	const openSpy = spyOn(fs, "open").mockImplementation(((target: unknown, ...rest: unknown[]) => {
		if (same(target)) return denied("fs.open");
		return Reflect.apply(originalOpen, fs, [target, ...rest]);
	}) as typeof fs.open);
	const nodePromisesOpenSpy = spyOn(nodeFs.promises, "open").mockImplementation(((
		target: unknown,
		...rest: unknown[]
	) => {
		if (same(target)) return denied("nodeFs.promises.open");
		return Reflect.apply(originalNodePromisesOpen, nodeFs.promises, [target, ...rest]);
	}) as typeof nodeFs.promises.open);
	const fileSpy = spyOn(Bun, "file").mockImplementation(
		(target: string | URL | Uint8Array | ArrayBufferLike | number, options?: BlobPropertyBag) => {
			const actual = originalFile(target as string, options);
			if (!same(target)) return actual;
			return new Proxy(actual, {
				get(object, key) {
					if (["text", "bytes", "arrayBuffer", "stream", "slice"].includes(String(key)))
						return () => denied(`Bun.file.${String(key)}`);
					const value = Reflect.get(object, key, object);
					return typeof value === "function" ? value.bind(object) : value;
				},
			});
		},
	);
	return {
		events,
		restore() {
			fileSpy.mockRestore();
			nodePromisesOpenSpy.mockRestore();
			openSpy.mockRestore();
			readSpy.mockRestore();
		},
	};
}

const readers: Array<[string, string, (marker: string) => string]> = [
	["plain.txt", ":raw", marker => `${marker}\nsecond\nthird`],
	["range.txt", ":1-2", marker => `${marker}\nsecond\nthird`],
	["multi.txt", ":1,3:raw", marker => `${marker}\nsecond\nthird`],
	["summary.ts", "", summaryText],
	["query.json", "?q=.marker&raw=true", marker => JSON.stringify({ marker })],
	["query-extensionless", "?q=.marker&raw=true", marker => JSON.stringify({ marker })],
	["notebook.ipynb", "", notebook],
	["profile.cpuprofile", "", profile],
	["profile.sample.txt", "", sample],
	["conflict.txt", ":conflicts", conflict],
	["vector.svg", ":raw", marker => `<svg>${marker}</svg>`],
];

describe("authoritative read content across consumers", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-acp-content-"));
		InternalUrlRouter.resetForTests();
		LocalProtocolHandler.resetOverrideForTests();
		resetRegisteredArtifactDirsForTests();
	});
	afterEach(async () => {
		InternalUrlRouter.resetForTests();
		LocalProtocolHandler.resetOverrideForTests();
		resetRegisteredArtifactDirsForTests();
		await removeWithRetries(dir);
	});

	for (const [name, selector, make] of readers) {
		for (const code of [-32602, -32601]) {
			it(`propagates ${code} without a disk/header read: ${name}${selector}`, async () => {
				const file = path.join(dir, name);
				await fs.writeFile(file, make(DISK));
				let calls = 0;
				const refusal = Object.assign(new Error("DUMMY_DENIAL"), { code });
				const bridge: ClientBridge = {
					capabilities: { readTextFile: true },
					readTextFile: async () => {
						calls++;
						throw refusal;
					},
				};
				const guard = forbidDiskContent(file);
				try {
					await expect(
						new ReadTool(session(dir, bridge)).execute("denial", { path: file + selector }),
					).rejects.toThrow("DUMMY_DENIAL");
					expect(calls).toBe(1);
					expect(guard.events).toEqual([]);
				} finally {
					guard.restore();
				}
			});
		}
		it(`fails closed for an advertised missing method: ${name}${selector}`, async () => {
			const file = path.join(dir, name);
			await fs.writeFile(file, make(DISK));
			const guard = forbidDiskContent(file);
			try {
				await expect(
					new ReadTool(session(dir, { capabilities: { readTextFile: true } })).execute("missing", {
						path: file + selector,
					}),
				).rejects.toThrow("provides no readTextFile method");
				expect(guard.events).toEqual([]);
			} finally {
				guard.restore();
			}
		});
		if (selector !== ":conflicts")
			it(`renders only editor bytes: ${name}${selector}`, async () => {
				const file = path.join(dir, name);
				await fs.writeFile(file, make(DISK));
				if (name.endsWith(".ts")) expect(wasmGrammarFor({ path: file })?.installed ?? true).toBe(true);
				const { bridge, calls } = bridgeReturning(make(EDITOR));
				const guard = forbidDiskContent(file);
				try {
					const result = await new ReadTool(session(dir, bridge)).execute("editor", { path: file + selector });
					expect(text(result)).toContain(EDITOR);
					expect(text(result)).not.toContain(DISK);
					expect(calls).toEqual([file]);
					expect(guard.events).toEqual([]);
					if (name.endsWith(".cpuprofile")) expect(text(result)).toContain("Summarized view of a V8 .cpuprofile");
					if (name.endsWith(".ts")) expect(result.details?.summary?.elidedSpans).toBeGreaterThan(0);
				} finally {
					guard.restore();
				}
			});
	}

	it("direct summaries propagate denial before the parser and use actual elisions", async () => {
		const file = path.join(dir, "direct.ts");
		await fs.writeFile(file, summaryText(DISK));
		expect(wasmGrammarFor({ path: file })?.installed ?? true).toBe(true);
		for (const code of [-32601, -32602]) {
			let calls = 0;
			const bridge: ClientBridge = {
				capabilities: { readTextFile: true },
				readTextFile: async () => {
					calls++;
					throw Object.assign(new Error("DIRECT_DENIAL"), { code });
				},
			};
			const guard = forbidDiskContent(file);
			try {
				await expect(trySummarize(session(dir, bridge), file, 1)).rejects.toThrow("DIRECT_DENIAL");
				expect(calls).toBe(1);
				expect(guard.events).toEqual([]);
			} finally {
				guard.restore();
			}
		}
		const { bridge, calls } = bridgeReturning(summaryText(EDITOR));
		const result = await trySummarize(session(dir, bridge), file, 1);
		expect(result?.parsed).toBe(true);
		expect(result?.elided).toBe(true);
		expect(calls).toEqual([file]);
	});

	it("summary snapshot and seen rows correspond to the parsed editor buffer", async () => {
		const file = path.join(dir, "snapshot.ts");
		await fs.writeFile(file, summaryText(DISK));
		expect(wasmGrammarFor({ path: file })?.installed ?? true).toBe(true);
		const editor = summaryText(EDITOR);
		const { bridge, calls } = bridgeReturning(editor);
		const s = session(dir, bridge);
		const result = await new ReadTool(s).execute("summary", { path: file });
		expect(result.details?.summary?.elidedLines).toBeGreaterThan(0);
		expect(text(result)).toContain(EDITOR);
		expect(text(result)).not.toContain(DISK);
		const store = getEditStore(s);
		const tag = store.headHash(file)!;
		expect(store.byHashText(file, tag)).toBe(editor);
		expect(store.seenLines(file, tag)).toContain(1);
		expect(store.seenLines(file, tag)).not.toContain(2);
		expect(calls).toEqual([file]);
	});

	for (const disk of ["disk", "disk1\ndisk2\ndisk3", "disk1\ndisk2\ndisk3\ndisk4\ndisk5"]) {
		for (const editorLines of [
			[`${EDITOR}_last`],
			[`${EDITOR}_first`, `${EDITOR}_last`],
			[`${EDITOR}_first`, "middle1", "middle2", "middle3", `${EDITOR}_last`],
		]) {
			for (const selector of [":-1:raw", ":1,-1:raw"]) {
				it(`resolves ${selector} with disk=${disk.length}, editor=${editorLines.length}`, async () => {
					const file = path.join(dir, "tail.txt");
					await fs.writeFile(file, disk);
					const editor = editorLines.join("\n");
					const expected =
						selector === ":-1:raw"
							? editorLines.at(-1)!
							: [...new Set([0, editorLines.length - 1])].map(i => editorLines[i]).join("\n");
					const { bridge, calls } = bridgeReturning(editor);
					const s = session(dir, bridge);
					const guard = forbidDiskContent(file);
					try {
						expect(text(await new ReadTool(s).execute("tail", { path: file + selector }))).toBe(expected);
						expect(getEditStore(s).headText(file)).toBe(editor);
						expect(calls).toEqual([file]);
						expect(guard.events).toEqual([]);
					} finally {
						guard.restore();
					}
				});
			}
		}
	}

	it("does not open even the large-file header before an advertised refusal", async () => {
		const file = path.join(dir, "large.txt");
		await fs.writeFile(file, DISK.repeat(300_000));
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				throw new Error("LARGE_DENIAL");
			},
		};
		const guard = forbidDiskContent(file);
		try {
			await expect(new ReadTool(session(dir, bridge)).execute("large", { path: file })).rejects.toThrow(
				"LARGE_DENIAL",
			);
			expect(guard.events).toEqual([]);
		} finally {
			guard.restore();
		}
	});

	it("registers editor conflicts, refreshes shifts, snapshots editor text, and honors later revocation", async () => {
		const file = path.join(dir, "conflicts.txt");
		await fs.writeFile(file, conflict(DISK));
		let editor = conflict(EDITOR);
		let refused = false;
		let calls = 0;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				calls++;
				if (refused) throw new Error("REVOKED");
				return editor;
			},
		};
		const s = session(dir, bridge);
		const tool = new ReadTool(s);
		const guard = forbidDiskContent(file);
		try {
			const listing = await tool.execute("list", { path: `${file}:conflicts` });
			expect(listing.details?.conflictCount).toBe(1);
			const id = s.state!.conflictHistory!.entries()[0]!.id;
			expect(s.state!.conflictHistory!.get(id)?.oursLines).toEqual([EDITOR]);
			editor = `shifted\n${editor}`;
			const result = await tool.execute("side", { path: `conflict://${id}/ours` });
			expect(text(result)).toContain(EDITOR);
			expect(text(result)).not.toContain(DISK);
			expect(getEditStore(s).headText(file)).toBe(editor);
			expect(result.details?.displayContent?.startLine).toBe(4);
			refused = true;
			for (const suffix of ["/ours:raw", "/theirs:1", ":raw"])
				await expect(tool.execute("revoked", { path: `conflict://${id}${suffix}` })).rejects.toThrow("REVOKED");
			expect(calls).toBe(5);
			expect(guard.events).toEqual([]);
		} finally {
			guard.restore();
		}
	});

	it("also checks permission for conflicts registered before a client was attached", async () => {
		const file = path.join(dir, "old-conflict.txt");
		await fs.writeFile(file, conflict(DISK));
		const s = session(dir);
		const tool = new ReadTool(s);
		await tool.execute("old", { path: `${file}:conflicts` });
		const id = s.state!.conflictHistory!.entries()[0]!.id;
		s.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				throw new Error("NOW_DENIED");
			},
		});
		const guard = forbidDiskContent(file);
		try {
			await expect(tool.execute("old-id", { path: `conflict://${id}/ours:raw` })).rejects.toThrow("NOW_DENIED");
			expect(guard.events).toEqual([]);
		} finally {
			guard.restore();
		}
	});

	it("retains local:// and file-backed artifact ownership for bare, ranged, raw, JSON and conflict reads", async () => {
		const artifacts = path.join(dir, "artifacts");
		await fs.mkdir(path.join(artifacts, "local"), { recursive: true });
		const local = path.join(artifacts, "local", "owned.ts");
		await fs.writeFile(local, summaryText(DISK));
		await fs.writeFile(path.join(artifacts, "0.read.ts"), summaryText(DISK));
		await fs.writeFile(path.join(artifacts, "local", "data.json"), JSON.stringify({ marker: DISK }));
		await fs.writeFile(path.join(artifacts, "local", "conflict.txt"), conflict(DISK));
		expect(wasmGrammarFor({ path: local })?.installed ?? true).toBe(true);
		LocalProtocolHandler.setOverride({
			getArtifactsDir: () => artifacts,
			getSessionId: () => "synthetic-read-authority",
		});
		const unregister = registerArtifactsDir(artifacts);
		let calls = 0;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				calls++;
				throw new Error("NOT_OWNER");
			},
		};
		const s = session(dir, bridge);
		const tool = new ReadTool(s);
		try {
			for (const url of ["local://owned.ts", "artifact://0"]) {
				const bare = await tool.execute("owned-summary", { path: url });
				expect(text(bare)).toContain(DISK);
				expect(bare.details?.summary?.elidedSpans).toBeGreaterThan(0);
				for (const selector of [":raw", ":1-4:raw"])
					expect(text(await tool.execute("owned", { path: url + selector }))).toContain(DISK);
			}
			expect(text(await tool.execute("owned-json", { path: "local://data.json?q=.marker&raw=true" }))).toContain(
				DISK,
			);
			await tool.execute("owned-conflicts", { path: "local://conflict.txt:conflicts" });
			const id = s.state!.conflictHistory!.entries()[0]!.id;
			expect(text(await tool.execute("owned-side", { path: `conflict://${id}/ours:raw` }))).toBe(DISK);
			expect(calls).toBe(0);
		} finally {
			unregister();
		}
	});

	it("preserves path normalization and literal filename precedence", async () => {
		const home = path.join(dir, "dummy-home");
		await fs.mkdir(home);
		await fs.mkdir(path.join(dir, "nested"));
		const cases = [
			["relative.txt", path.join(dir, "relative.txt")],
			[path.join(dir, "absolute.txt"), path.join(dir, "absolute.txt")],
			[pathToFileURL(path.join(dir, "url.txt")).href, path.join(dir, "url.txt")],
			[path.join(dir, "literal:1"), path.join(dir, "literal:1")],
			[path.join(dir, "literal.json?q=.x"), path.join(dir, "literal.json?q=.x")],
			[path.join(dir, "space\\ name.txt"), path.join(dir, "space name.txt")],
			["unique.txt", path.join(dir, "nested", "unique.txt")],
			["~/tilde.txt", path.join(home, "tilde.txt")],
		];
		for (const [, file] of cases) await fs.writeFile(file!, DISK);
		const homeSpy = spyOn(os, "homedir").mockReturnValue(home);
		try {
			for (const [requested, file] of cases) {
				const calls: string[] = [];
				const bridge: ClientBridge = {
					capabilities: { readTextFile: true },
					readTextFile: async params => {
						calls.push(params.path);
						throw new Error("PATH_DENIAL");
					},
				};
				await expect(new ReadTool(session(dir, bridge)).execute("path", { path: requested! })).rejects.toThrow(
					"PATH_DENIAL",
				);
				expect(calls).toEqual([file!]);
			}
		} finally {
			homeSpy.mockRestore();
		}
	});

	it("uses the acquired buffer for conflict warnings on ordinary reads too", async () => {
		const file = path.join(dir, "inline-conflict.txt");
		await fs.writeFile(file, conflict(DISK));
		const { bridge, calls } = bridgeReturning(conflict(EDITOR));
		const s = session(dir, bridge);
		const guard = forbidDiskContent(file);
		try {
			const result = await new ReadTool(s).execute("inline", { path: `${file}:1-7:raw` });
			expect(text(result)).toContain(EDITOR);
			expect(text(result)).not.toContain(DISK);
			expect(result.details?.conflictCount).toBe(1);
			expect(calls).toEqual([file]);
			expect(guard.events).toEqual([]);
		} finally {
			guard.restore();
		}
	});

	it("keeps large owned code local even when it exceeds the summary and buffer caps", async () => {
		const artifacts = path.join(dir, "artifacts");
		await fs.mkdir(path.join(artifacts, "local"), { recursive: true });
		await fs.writeFile(path.join(artifacts, "local", "large.ts"), `// ${DISK}\n`.repeat(300_000));
		LocalProtocolHandler.setOverride({
			getArtifactsDir: () => artifacts,
			getSessionId: () => "synthetic-read-authority",
		});
		let calls = 0;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				calls++;
				throw new Error("NOT_OWNER");
			},
		};
		const result = await new ReadTool(session(dir, bridge)).execute("large-owned", { path: "local://large.ts" });
		expect(text(result)).toContain(DISK);
		expect(calls).toBe(0);
	});

	for (const capabilities of [{}, { readTextFile: false }]) {
		it(`keeps local readers with ${JSON.stringify(capabilities)}, even with a callable method`, async () => {
			const bridge: ClientBridge = {
				capabilities,
				readTextFile: async () => {
					throw new Error("MUST_NOT_CALL");
				},
			};
			const tool = new ReadTool(session(dir, bridge));
			for (const [name, selector, make] of readers.filter(row => row[1] !== ":conflicts")) {
				const file = path.join(dir, name);
				await fs.writeFile(file, make(DISK));
				if (name.endsWith(".ts")) expect(wasmGrammarFor({ path: file })?.installed ?? true).toBe(true);
				expect(text(await tool.execute("local", { path: file + selector }))).toContain(DISK);
			}
		});
	}

	it("surfaces local EACCES when no text capability is advertised", async () => {
		const file = path.join(dir, "eacces.txt");
		await fs.writeFile(file, DISK);
		const original = fs.open;
		const denied = Object.assign(new Error("DUMMY_EACCES"), { code: "EACCES" });
		const readSpy = spyOn(fs, "readFile").mockRejectedValue(denied);
		const openSpy = spyOn(fs, "open").mockImplementation(((target: unknown, ...rest: unknown[]) => {
			if (String(target) === file) return Promise.reject(denied);
			return Reflect.apply(original, fs, [target, ...rest]);
		}) as typeof fs.open);
		try {
			await expect(new ReadTool(session(dir)).execute("local-denial", { path: `${file}:raw` })).rejects.toThrow(
				"DUMMY_EACCES",
			);
		} finally {
			openSpy.mockRestore();
			readSpy.mockRestore();
		}
	});

	it("does not sniff disguised binaries or reopen them after a client refuses raw reads", async () => {
		for (const [name, bytes] of [
			["image.txt", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])],
			["binary.txt", Buffer.from([127, 69, 76, 70, 0, 0, 0])],
		] as const) {
			const file = path.join(dir, name);
			await fs.writeFile(file, bytes);
			for (const selector of ["", ":raw", ":1-2:raw"]) {
				const bridge: ClientBridge = {
					capabilities: { readTextFile: true },
					readTextFile: async () => {
						throw new Error("BINARY_DENIAL");
					},
				};
				const guard = forbidDiskContent(file);
				try {
					await expect(
						new ReadTool(session(dir, bridge)).execute("binary", { path: file + selector }),
					).rejects.toThrow("BINARY_DENIAL");
					expect(guard.events).toEqual([]);
				} finally {
					guard.restore();
				}
			}
		}
	});

	it("refuses native byte/container routes without a local content read", async () => {
		for (const requested of [
			"fixture.zip",
			"fixture.zip:member.txt",
			"fixture.zip:raw",
			"fixture.db",
			"fixture.db:items",
			"fixture.db:raw",
			"fixture.pdf",
			"fixture.pdf:raw",
			"fixture.mp4",
			"fixture.svg:img",
		]) {
			const name = requested.split(":")[0]!;
			const file = path.join(dir, name);
			await fs.writeFile(file, DISK);
			const { bridge } = bridgeReturning(EDITOR);
			const guard = forbidDiskContent(file);
			try {
				await expect(new ReadTool(session(dir, bridge)).execute("native", { path: requested })).rejects.toThrow(
					"requires local binary bytes",
				);
				expect(guard.events).toEqual([]);
			} finally {
				guard.restore();
			}
		}
	});

	it("keeps native SQLite reads available in standalone-style local-only sessions", async () => {
		const file = path.join(dir, "local.db");
		const db = new Database(file);
		db.run("CREATE TABLE fixtures (marker TEXT)");
		db.run("INSERT INTO fixtures VALUES (?)", [DISK]);
		db.close();
		expect(text(await new ReadTool(session(dir)).execute("sqlite", { path: `${file}:fixtures` }))).toContain(DISK);
	});

	it("positive control: forbidDiskContent catches peekFile node:fs.promises.open header reads", async () => {
		const file = path.join(dir, "peek-control.json");
		await fs.writeFile(file, JSON.stringify({ marker: DISK }));
		const guard = forbidDiskContent(file);
		try {
			await expect(peekFile(file, 64, bytes => bytes)).rejects.toThrow(
				"Unexpected local content acquisition: nodeFs.promises.open",
			);
			expect(guard.events).toEqual(["nodeFs.promises.open"]);
		} finally {
			guard.restore();
		}
	});

	it("rejects malformed ACP read_text_file responses ({}, content:null, non-string) without disk fallback and accepts empty string", async () => {
		for (const [name, selector, make] of [
			["plain.txt", ":raw", (m: string) => `${m}\nsecond`],
			["multi.txt", ":1,2:raw", (m: string) => `${m}\nsecond`],
			["query.json", "?q=.marker&raw=true", (m: string) => JSON.stringify({ marker: m })],
			["summary.ts", "", summaryText],
			["conflict.txt", ":conflicts", conflict],
			["disguised-png.txt", ":raw", () => "\x89PNG\r\n\x1a\n" + DISK],
		] as const) {
			const file = path.join(dir, name);
			await fs.writeFile(file, make(DISK));
			for (const badResponse of [{}, { content: null }, { content: 42 }, null, undefined]) {
				const conn = { readTextFile: async () => badResponse } as unknown as AgentSideConnection;
				const acpBridge = createAcpClientBridge(conn, "sess-1", { fs: { readTextFile: true } });
				const guard = forbidDiskContent(file);
				try {
					await expect(
						new ReadTool(session(dir, acpBridge)).execute("bad-acp", { path: file + selector }),
					).rejects.toThrow(/string content|non-string response/);
					expect(guard.events).toEqual([]);
				} finally {
					guard.restore();
				}
				const rawBridge: ClientBridge = {
					capabilities: { readTextFile: true },
					readTextFile: (async () =>
						(badResponse as { content?: unknown } | undefined)
							?.content) as unknown as ClientBridge["readTextFile"],
				};
				const rawGuard = forbidDiskContent(file);
				try {
					await expect(
						new ReadTool(session(dir, rawBridge)).execute("bad-raw", { path: file + selector }),
					).rejects.toThrow("non-string response");
					expect(rawGuard.events).toEqual([]);
				} finally {
					rawGuard.restore();
				}
			}
		}
		const emptyFile = path.join(dir, "empty-ok.txt");
		await fs.writeFile(emptyFile, DISK);
		const emptyConn = { readTextFile: async () => ({ content: "" }) } as unknown as AgentSideConnection;
		const emptyBridge = createAcpClientBridge(emptyConn, "sess-1", { fs: { readTextFile: true } });
		const emptyGuard = forbidDiskContent(emptyFile);
		try {
			const res = await new ReadTool(session(dir, emptyBridge)).execute("empty-acp", { path: `${emptyFile}:raw` });
			expect(text(res)).not.toContain(DISK);
			expect(emptyGuard.events).toEqual([]);
		} finally {
			emptyGuard.restore();
		}
	});

	// Synthetic image headers only; an ACP client hands them back decoded as text.
	const PNG = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
		"base64",
	);
	const JPEG = Buffer.from([
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
		0x00, 0xff, 0xd9,
	]);
	const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0xc3, 0xa9, 0x00, 0x00]), Buffer.from("WEBPVP8 ")]);
	const HEIC = Buffer.concat([
		Buffer.from([0x00, 0x00, 0x00, 0x9c]),
		Buffer.from("ftypheic"),
		Buffer.alloc(4),
		Buffer.from("mif1heic"),
	]);
	const decodings: Array<[string, (bytes: Buffer) => string]> = [
		["utf-8 replacement", bytes => new TextDecoder("utf-8").decode(bytes)],
		["latin1", bytes => bytes.toString("latin1")],
		["windows-1252", bytes => bytes.toString("latin1").replace("\x89", "\u2030")],
	];
	const rasterNames = ["photo.png", "photo.jpg", "renamed.txt", "extensionless"];
	const rasterSelectors = ["", ":raw", ":1-2:raw", ":conflicts", "?q=.marker&raw=true", "?q=describe"];

	async function expectClientRasterRefused(name: string, selector: string, disk: Buffer, editor: string) {
		const file = path.join(dir, name);
		await fs.writeFile(file, disk);
		const { bridge, calls } = bridgeReturning(editor);
		const guard = forbidDiskContent(file);
		try {
			await expect(new ReadTool(session(dir, bridge)).execute("raster", { path: file + selector })).rejects.toThrow(
				"requires local binary bytes",
			);
			expect(calls).toEqual([file]);
			expect(guard.events).toEqual([]);
		} finally {
			guard.restore();
		}
	}

	for (const [fixture, bytes] of [
		["png", PNG],
		["jpeg", JPEG],
	] as const) {
		for (const [decoding, decode] of decodings) {
			it(`refuses ${decoding}-decoded ${fixture} client text for every name and selector without disk fallback`, async () => {
				for (const name of rasterNames)
					for (const selector of rasterSelectors)
						await expectClientRasterRefused(name, selector, bytes, decode(bytes));
			});
		}
	}

	it("refuses decoded WebP and HEIC client text whose length fields lost bytes", async () => {
		for (const bytes of [WEBP, HEIC])
			for (const [, decode] of decodings)
				for (const name of ["renamed.txt", "extensionless"])
					await expectClientRasterRefused(name, "", bytes, decode(bytes));
	});

	it("refuses damaged client text under a raster name even without a surviving signature", async () => {
		for (const name of ["photo.png", "photo.JPG", "photo.webp", "photo.heic"])
			for (const selector of ["", ":raw"])
				await expectClientRasterRefused(name, selector, PNG, `\uFFFD${EDITOR}\nsecond`);
	});

	it("renders valid editor text under a raster extension instead of refusing it", async () => {
		for (const [name, selector, editor] of [
			["photo.png", "", `${EDITOR}\nsecond`],
			["photo.jpg", ":raw", `${EDITOR}\nsecond`],
			["photo.png", "?q=.marker&raw=true", JSON.stringify({ marker: EDITOR })],
		] as const) {
			const file = path.join(dir, name);
			await fs.writeFile(file, PNG);
			const { bridge, calls } = bridgeReturning(editor);
			const guard = forbidDiskContent(file);
			try {
				const result = await new ReadTool(session(dir, bridge)).execute("text-in-raster-name", {
					path: file + selector,
				});
				expect(text(result)).toContain(EDITOR);
				expect(calls).toEqual([file]);
				expect(guard.events).toEqual([]);
			} finally {
				guard.restore();
			}
		}
	});
});
