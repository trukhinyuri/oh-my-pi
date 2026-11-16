import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	SessionIndex,
	TerminalManager,
	createFileLister,
	dispatchLocalOrAcpExt,
	emitTimelineResetForRuntime,
	flushTimelineEmitForRuntime,
	queueItemEmitForRuntime,
	readSessionHeader,
	renameSessionLocalWithIndex,
	toggleAutomationInStore,
} from "../electron/lib/main-resources.mjs";

function makeFakeProc(pid = 4242) {
	const proc = new EventEmitter();
	proc.pid = pid;
	proc.stdout = new EventEmitter();
	proc.stderr = new EventEmitter();
	proc.stdin = Object.assign(new EventEmitter(), {
		writable: true,
		written: [],
		write(chunk) {
			this.written.push(String(chunk));
		},
		end() {
			this.writable = false;
		},
	});
	proc.killedSignals = [];
	proc.kill = (sig = "SIGTERM") => {
		proc.killedSignals.push(sig);
		return true;
	};
	return proc;
}

describe("omp-desktop main resources (D-14, D-15, D-16, D-20, D-21, D-11/BC-07)", () => {
	test("D-14: renameSessionLocalWithIndex does not rewrite live JSONL wholesale and preserves concurrent appends", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-d14-"));
		try {
			const sessionId = "019a0000-0000-7000-8000-000000000014";
			const file = path.join(tmpDir, `2026-11-02T10-00-00-000Z_${sessionId}.jsonl`);
			const shortSlot = JSON.stringify({
				type: "title",
				v: 1,
				title: "Old",
				source: "auto",
				updatedAt: "2026-11-02T10:00:00.000Z",
				pad: "",
			});
			const sessionHeader = JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: "2026-11-02T10:00:00.000Z",
				cwd: tmpDir,
			});
			await fsp.writeFile(file, `${shortSlot}\n${sessionHeader}\n`, "utf8");

			let appendedDuringRename = false;
			const concurrentLines = Array.from({ length: 25 }, (_, idx) =>
				JSON.stringify({
					type: "message",
					id: `msg-${idx}`,
					parentId: idx === 0 ? null : `msg-${idx - 1}`,
					timestamp: "2026-11-02T10:00:01.000Z",
					message: { role: "user", content: `concurrent line ${idx}` },
				}),
			);

			const wrappedFsp = {
				...fsp,
				async open(target, flags) {
					const handle = await fsp.open(target, flags);
					// Simulate a live agent writer appending lines while rename inspects the header.
					if (!appendedDuringRename) {
						appendedDuringRename = true;
						await fsp.appendFile(target, `${concurrentLines.join("\n")}\n`, "utf8");
					}
					return handle;
				},
			};

			const fakeIndex = {
				async resolve(id) {
					return id === sessionId ? { sessionId, file } : null;
				},
			};

			const longNewTitle =
				"Renamed session with a very long title that exceeds the original first-line slot byte length";
			const ok = await renameSessionLocalWithIndex(sessionId, longNewTitle, {
				sessionIndex: fakeIndex,
				fsp: wrappedFsp,
			});
			expect(ok).toBe(true);

			const finalContent = await fsp.readFile(file, "utf8");
			const lines = finalContent.trim().split("\n");
			// 1 title slot + 1 session header + 25 concurrent message lines + 1 appended title_change entry = 28 lines
			expect(lines.length).toBe(28);
			for (let i = 0; i < concurrentLines.length; i++) {
				expect(lines).toContain(concurrentLines[i]);
			}
			const lastEntry = JSON.parse(lines[lines.length - 1]);
			expect(lastEntry.type).toBe("title_change");
			expect(lastEntry.title).toBe(longNewTitle);

			const parsedHeader = await readSessionHeader(file, 65536);
			expect(parsedHeader?.title).toBe(longNewTitle);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("D-15: TerminalManager.release removes terminals from #terms/list() and bounds acpOutput", async () => {
		const procs = [];
		const events = [];
		const manager = new TerminalManager({
			spawn: () => {
				const p = makeFakeProc(10000 + procs.length);
				procs.push(p);
				return p;
			},
			broadcast: (type, payload) => events.push({ type, payload }),
			outputCap: 512,
			emitIntervalMs: 5,
		});

		const t1 = manager.createAcp({ command: "echo 1", outputByteLimit: 64 });
		const t2 = manager.createAcp({ command: "echo 2" }); // no outputByteLimit -> bounded by outputCap (512)
		const t3 = manager.createAcp({ command: "echo 3", outputByteLimit: 2048 }); // > outputCap -> capped at 512

		expect(manager.list().length).toBe(3);

		// Stream multi-byte UTF-8 data exceeding both 64B and 512B caps
		const chunk = "αβγδεζηθικλμνξοπρστυφχψω-0123456789\n".repeat(30);
		procs[0].stdout.emit("data", Buffer.from(chunk, "utf8"));
		procs[1].stdout.emit("data", Buffer.from(chunk, "utf8"));
		procs[2].stdout.emit("data", Buffer.from(chunk, "utf8"));

		const out1 = manager.output(t1.terminalId);
		expect(out1.truncated).toBe(true);
		expect(Buffer.byteLength(out1.output, "utf8")).toBeLessThanOrEqual(64);

		const out2 = manager.output(t2.terminalId);
		expect(out2.truncated).toBe(true);
		expect(Buffer.byteLength(out2.output, "utf8")).toBeLessThanOrEqual(512);

		const out3 = manager.output(t3.terminalId);
		expect(out3.truncated).toBe(true);
		expect(Buffer.byteLength(out3.output, "utf8")).toBeLessThanOrEqual(512);

		// Release all 3 terminals and finish their processes
		manager.release(t1.terminalId);
		manager.release(t2.terminalId);
		manager.release(t3.terminalId);

		expect(manager.get(t1.terminalId)).toBeUndefined();
		expect(manager.get(t2.terminalId)).toBeUndefined();
		expect(manager.get(t3.terminalId)).toBeUndefined();
		expect(manager.list()).toEqual([]);

		// Emit exit after release: must remain excluded from list() and not emit terminal-update
		const eventsBeforeExit = events.length;
		procs[0].emit("exit", 0, null);
		procs[1].emit("exit", 0, null);
		procs[2].emit("exit", 0, null);

		expect(manager.list()).toEqual([]);
		expect(events.slice(eventsBeforeExit)).toEqual([]);
	});

	test("D-16: timeline-update emits kind:'append' deltas for text and thought and terminal-update emits kind:'terminal-append'", () => {
		const events = [];
		const broadcast = (type, payload) => events.push({ type, payload });
		const rt = {
			sessionId: "sess-d16",
			timeline: [],
			itemIndex: new Map(),
			toolItems: new Map(),
			pendingEmit: new Map(),
			emitTimer: null,
			replaying: false,
		};

		const assistant = {
			kind: "assistant",
			id: "asst-1",
			text: "",
			thoughtText: "step 1",
			isThinking: true,
			isStreaming: true,
			timestamp: 1000,
		};
		rt.timeline.push(assistant);
		rt.itemIndex.set(assistant.id, assistant);

		// First flush -> full upsert
		queueItemEmitForRuntime(rt, assistant, broadcast, 33);
		clearTimeout(rt.emitTimer);
		flushTimelineEmitForRuntime(rt, broadcast);

		expect(events.length).toBe(1);
		expect(events[0]).toEqual({
			type: "timeline-update",
			payload: {
				sessionId: "sess-d16",
				op: "upsert",
				items: [{ ...assistant, thoughtText: "step 1" }],
			},
		});

		// Subsequent thought growth -> kind: 'append', field: 'thought'
		assistant.thoughtText += " + step 2";
		rt.pendingEmit.set(assistant.id, assistant);
		flushTimelineEmitForRuntime(rt, broadcast);

		expect(events.length).toBe(2);
		expect(events[1]).toEqual({
			type: "timeline-update",
			payload: {
				sessionId: "sess-d16",
				kind: "append",
				id: "asst-1",
				field: "thought",
				value: " + step 2",
			},
		});

		// Transition from thinking to text changes isThinking -> full upsert once
		assistant.isThinking = false;
		assistant.text = "Hello";
		rt.pendingEmit.set(assistant.id, assistant);
		flushTimelineEmitForRuntime(rt, broadcast);

		expect(events.length).toBe(3);
		expect(events[2].payload.op).toBe("upsert");

		// Stream 40 text chunks -> all 40 emit kind: 'append', field: 'text'
		for (let i = 0; i < 40; i++) {
			assistant.text += ` chunk-${i}`;
			rt.pendingEmit.set(assistant.id, assistant);
			flushTimelineEmitForRuntime(rt, broadcast);
		}
		const textAppends = events.slice(3);
		expect(textAppends.length).toBe(40);
		expect(textAppends[0]).toEqual({
			type: "timeline-update",
			payload: {
				sessionId: "sess-d16",
				kind: "append",
				id: "asst-1",
				field: "text",
				value: " chunk-0",
			},
		});
		expect(textAppends[39].payload).toEqual({
			sessionId: "sess-d16",
			kind: "append",
			id: "asst-1",
			field: "text",
			value: " chunk-39",
		});

		// Reset also seeds snapshots so next append is a delta
		emitTimelineResetForRuntime(rt, broadcast);
		assistant.text += " after-reset";
		rt.pendingEmit.set(assistant.id, assistant);
		flushTimelineEmitForRuntime(rt, broadcast);
		expect(events[events.length - 1].payload).toEqual({
			sessionId: "sess-d16",
			kind: "append",
			id: "asst-1",
			field: "text",
			value: " after-reset",
		});

		// Terminal emits: first full emit, then kind: 'terminal-append'
		const termEvents = [];
		let proc;
		const termMgr = new TerminalManager({
			spawn: () => {
				proc = makeFakeProc(9999);
				return proc;
			},
			broadcast: (type, payload) => termEvents.push({ type, payload }),
			emitIntervalMs: 1000,
		});
		const { terminalId } = termMgr.createAcp({ command: "ls" });
		expect(termEvents.length).toBe(1);
		expect(termEvents[0].payload.tab.id).toBe(terminalId);

		proc.stdout.emit("data", Buffer.from("line 1\n", "utf8"));
		proc.emit("exit", 0, null);
		expect(termEvents.length).toBe(2);
		expect(termEvents[1]).toEqual({
			type: "terminal-update",
			payload: {
				kind: "terminal-append",
				id: terminalId,
				chunk: "line 1\n",
			},
		});
	});

	test("D-20: createFileLister cancels previous rg child for same window and caches per cwd for 5 s", async () => {
		let clock = 1_000;
		const spawned = [];
		const listFiles = createFileLister({
			now: () => clock,
			ttlMs: 5_000,
			timeoutMs: 4_000,
			spawn: (_cmd, _args, opts) => {
				const child = makeFakeProc(2000 + spawned.length);
				child.cwd = opts.cwd;
				spawned.push(child);
				return child;
			},
		});

		// Start first request for window "win-1" (remains in-flight)
		const req1 = listFiles({ cwd: "/workspace/proj", query: "app", windowId: "win-1" });
		expect(spawned.length).toBe(1);
		spawned[0].stdout.emit("data", "partial/unwanted.ts\n");

		// Second request arrives for same window before first finishes -> kills child 0
		const req2 = listFiles({ cwd: "/workspace/proj", query: "main", windowId: "win-1" });
		expect(spawned[0].killedSignals).toContain("SIGTERM");
		await req1;

		expect(spawned.length).toBe(2);
		spawned[1].stdout.emit("data", "src/App.tsx\nsrc/main.tsx\nelectron/main.mjs\n");
		spawned[1].emit("close", 0);
		const res2 = await req2;
		expect(res2.total).toBe(3);
		expect(res2.files[0].name).toContain("main");

		// Third request within 5 s (at t = 4,500 ms) for same cwd -> served from cache without spawning rg
		clock = 4_500;
		const res3 = await listFiles({ cwd: "/workspace/proj", query: "App.tsx", windowId: "win-1" });
		expect(spawned.length).toBe(2);
		expect(res3.files[0].relativePath).toBe("src/App.tsx");

		// Fourth request after 5 s TTL expires (at t = 6,001 ms) -> spawns a new rg child
		clock = 6_001;
		const req4 = listFiles({ cwd: "/workspace/proj", query: "App", windowId: "win-1" });
		expect(spawned.length).toBe(3);
		spawned[2].stdout.emit("data", "src/App.tsx\n");
		spawned[2].emit("close", 0);
		const res4 = await req4;
		expect(res4.total).toBe(1);
	});

	test("D-21: SessionIndex enforces single-flight #scan and refreshes mtimeMs of already indexed files", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-d21-"));
		try {
			const bucketDir = path.join(tmpDir, "-home-user-proj");
			await fsp.mkdir(bucketDir, { recursive: true });
			const id1 = "019a0000-0000-7000-8000-000000000001";
			const id2 = "019a0000-0000-7000-8000-000000000002";
			const file1 = path.join(bucketDir, `2026-11-01T10-00-00-000Z_${id1}.jsonl`);
			const file2 = path.join(bucketDir, `2026-11-01T11-00-00-000Z_${id2}.jsonl`);
			await fsp.writeFile(file1, `${JSON.stringify({ type: "session", id: id1, cwd: "/proj" })}\n`, "utf8");
			await fsp.writeFile(file2, `${JSON.stringify({ type: "session", id: id2, cwd: "/proj" })}\n`, "utf8");

			const t1 = new Date("2026-11-01T10:00:00.000Z");
			const t2 = new Date("2026-11-01T11:00:00.000Z");
			await fsp.utimes(file1, t1, t1);
			await fsp.utimes(file2, t2, t2);

			let rootReaddirCount = 0;
			const countingFsp = {
				...fsp,
				async readdir(target, opts) {
					if (target === tmpDir) rootReaddirCount += 1;
					return fsp.readdir(target, opts);
				},
			};

			const index = new SessionIndex({
				sessionsDir: tmpDir,
				fsp: countingFsp,
				rescanIntervalMs: 0,
			});

			// Fire 4 concurrent scan calls -> single-flight must coalesce them into 1 root readdir
			await Promise.all([index.scan(true), index.scan(false), index.scan(true), index.scan(false)]);
			expect(rootReaddirCount).toBe(1);
			expect(index.list().map(e => e.sessionId)).toEqual([id2, id1]);

			// Update mtime of already-indexed file1 without adding new files to bucketDir
			const t3 = new Date("2026-11-02T12:00:00.000Z");
			await fsp.utimes(file1, t3, t3);

			const changed = await index.scan(false);
			expect(changed).toBe(true);
			expect(index.get(id1)?.mtimeMs).toBe(t3.getTime());
			expect(index.list().map(e => e.sessionId)).toEqual([id1, id2]);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("D-11/BC-07: _omp/automations/toggle persists in store while skills toggle/addMarketplace return unsupported:true", async () => {
		const store = {
			data: {
				activeCwd: "/tmp",
				automations: [
					{
						id: "auto-1",
						name: "Morning brief",
						schedule: "daily",
						cwd: "/tmp",
						model: "gemini-4-argon",
						effort: "high",
						prompt: "/morning",
						enabled: true,
						lastStatus: "idle",
					},
				],
			},
			update(patch) {
				Object.assign(this.data, patch);
			},
		};

		const listAutomations = async () => ({
			automations: store.data.automations.map(a => ({ ...a })),
		});

		const localExt = {
			"_omp/automations/list": () => listAutomations(),
			"_omp/automations/toggle": p => toggleAutomationInStore({ store, listAutomations, homeDir: "/tmp" }, p),
		};
		const localFirst = new Set(["_omp/automations/list", "_omp/automations/toggle"]);
		const unsupportedSet = new Set();
		const fakeAcp = {
			isUnsupported: m => unsupportedSet.has(m),
			markUnsupported: m => unsupportedSet.add(m),
			async request(m) {
				throw Object.assign(new Error(`Unknown ACP ext method: ${m}`), { code: -32601 });
			},
		};
		const isMethodNotFound = err => err?.code === -32601;

		const toggledOff = await dispatchLocalOrAcpExt({
			method: "_omp/automations/toggle",
			params: { id: "auto-1", enabled: false },
			localExt,
			localFirst,
			acp: fakeAcp,
			isMethodNotFound,
		});
		expect(toggledOff.success).toBe(true);
		expect(toggledOff.automation.enabled).toBe(false);
		expect(store.data.automations[0].enabled).toBe(false);

		const toggledOn = await dispatchLocalOrAcpExt({
			method: "_omp/automations/toggle",
			params: { id: "auto-1", enabled: true },
			localExt,
			localFirst,
			acp: fakeAcp,
			isMethodNotFound,
		});
		expect(toggledOn.success).toBe(true);
		expect(toggledOn.automation.enabled).toBe(true);
		expect(store.data.automations[0].enabled).toBe(true);

		const skillsToggle = await dispatchLocalOrAcpExt({
			method: "_omp/skills/toggle",
			params: { name: "browser", enabled: false },
			localExt,
			localFirst,
			acp: fakeAcp,
			isMethodNotFound,
		});
		expect(skillsToggle.unsupported).toBe(true);

		const addMarketplace = await dispatchLocalOrAcpExt({
			method: "_omp/skills/addMarketplace",
			params: { source: "https://example.com/skills.git" },
			localExt,
			localFirst,
			acp: fakeAcp,
			isMethodNotFound,
		});
		expect(addMarketplace.unsupported).toBe(true);
	});
});
