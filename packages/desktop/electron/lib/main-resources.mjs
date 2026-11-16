import { spawn as defaultSpawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const TERMINAL_TAB_OUTPUT_CAP = 256 * 1024;
export const DEFAULT_FILES_CACHE_TTL_MS = 5_000;

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expandHome(p, homeDir = os.homedir()) {
	if (typeof p !== "string" || p.length === 0) return p;
	if (p === "~") return homeDir;
	if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
	return p;
}

function errorMessage(err) {
	if (err instanceof Error) return err.message;
	if (isObject(err) && typeof err.message === "string") return err.message;
	return String(err);
}

function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function firstLine(text, max = 80) {
	const line = String(text ?? "")
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

async function mapLimit(items, limit, fn) {
	let index = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (index < items.length) {
			const current = index++;
			await fn(items[current], current);
		}
	});
	await Promise.all(workers);
}

// ─── D-21: SessionIndex with single-flight #scan and mtimeMs refresh ─────────

export function parseSessionFileName(name) {
	const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_(.+)\.jsonl$/.exec(name);
	if (!match) return null;
	return {
		createdAt: `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`,
		sessionId: match[6],
	};
}

export function extractUserText(message) {
	if (!isObject(message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => isObject(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

export async function readSessionHeader(file, maxBytes, fspImpl = fsp) {
	let handle;
	try {
		handle = await fspImpl.open(file, "r");
		const buffer = Buffer.alloc(maxBytes);
		const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
		const text = buffer.toString("utf8", 0, bytesRead);
		const lines = text.split("\n");
		const complete = bytesRead < maxBytes ? lines : lines.slice(0, -1);
		const header = { title: "", cwd: "", id: "", timestamp: "", firstUserText: "" };
		for (const line of complete) {
			if (!line) continue;
			if (line.startsWith('{"type":"title"') || line.startsWith('{"type":"title_change"')) {
				try {
					const parsed = JSON.parse(line);
					if (typeof parsed.title === "string" && parsed.title) {
						header.title = parsed.title;
					}
				} catch {
					// ignore malformed title line
				}
			} else if (line.startsWith('{"type":"session"')) {
				try {
					const parsed = JSON.parse(line);
					header.id = typeof parsed.id === "string" ? parsed.id : "";
					header.cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
					header.timestamp = typeof parsed.timestamp === "string" ? parsed.timestamp : "";
				} catch {
					// ignore malformed session line
				}
			} else if (!header.firstUserText && line.includes('"role":"user"') && line.startsWith('{"type":"message"')) {
				try {
					const parsed = JSON.parse(line);
					header.firstUserText = extractUserText(parsed.message);
				} catch {
					// partial or malformed line; keep scanning
				}
			}
		}
		return header;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

export class SessionIndex {
	#byId = new Map();
	#bucketMtimes = new Map();
	#sorted = null;
	#initialScan = null;
	#scanPromise = null;
	#rescanTimer = null;
	#headerQueueRunning = false;
	#sessionsDir;
	#fsp;
	#getTitleOverride;
	#onChanged;
	#rescanIntervalMs;
	#headerPriorityCount;
	#headerBackgroundCount;

	constructor({
		sessionsDir = path.join(os.homedir(), ".omp", "agent", "sessions"),
		fsp: fspImpl = fsp,
		getTitleOverride = () => undefined,
		onChanged = () => {},
		rescanIntervalMs = 20_000,
		headerPriorityCount = 400,
		headerBackgroundCount = 3000,
	} = {}) {
		this.#sessionsDir = sessionsDir;
		this.#fsp = fspImpl;
		this.#getTitleOverride = getTitleOverride;
		this.#onChanged = onChanged;
		this.#rescanIntervalMs = rescanIntervalMs;
		this.#headerPriorityCount = headerPriorityCount;
		this.#headerBackgroundCount = headerBackgroundCount;
	}

	ensureInitialScan() {
		if (!this.#initialScan) {
			this.#initialScan = this.#scan(true).then(() => {
				this.#loadHeadersInBackground();
				if (this.#rescanIntervalMs > 0) {
					this.#rescanTimer = setInterval(() => {
						this.#scan(false)
							.then((changed) => {
								if (changed) {
									this.#loadHeadersInBackground();
									this.#onChanged();
								}
							})
							.catch(() => {});
					}, this.#rescanIntervalMs);
				}
			});
		}
		return this.#initialScan;
	}

	stop() {
		clearInterval(this.#rescanTimer);
		this.#rescanTimer = null;
	}

	scan(initial = false) {
		return this.#scan(initial);
	}

	#scan(initial) {
		if (this.#scanPromise) return this.#scanPromise;
		this.#scanPromise = this.#runScan(Boolean(initial)).finally(() => {
			this.#scanPromise = null;
		});
		return this.#scanPromise;
	}

	async #runScan(initial) {
		const buckets = await this.#fsp.readdir(this.#sessionsDir, { withFileTypes: true }).catch(() => []);
		const filesToStat = [];
		const seenSessionIds = new Set();
		await mapLimit(
			buckets.filter((d) => d.isDirectory()),
			16,
			async (bucket) => {
				const dir = path.join(this.#sessionsDir, bucket.name);
				const dirStat = await this.#fsp.stat(dir).catch(() => null);
				if (!dirStat) return;
				const bucketUnchanged = !initial && this.#bucketMtimes.get(dir) === dirStat.mtimeMs;
				if (!bucketUnchanged) {
					this.#bucketMtimes.set(dir, dirStat.mtimeMs);
					const entries = await this.#fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
					for (const entry of entries) {
						if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".jsonl")) continue;
						const parsed = parseSessionFileName(entry.name);
						if (!parsed) continue;
						seenSessionIds.add(parsed.sessionId);
						filesToStat.push({ file: path.join(dir, entry.name), bucket: bucket.name, ...parsed });
					}
				}
			},
		);
		for (const existing of this.#byId.values()) {
			if (existing.file && !seenSessionIds.has(existing.sessionId)) {
				filesToStat.push({
					file: existing.file,
					bucket: existing.bucket,
					sessionId: existing.sessionId,
					createdAt: existing.createdAt,
				});
			}
		}
		let anyChanged = false;
		await mapLimit(filesToStat, 64, async (f) => {
			const st = await this.#fsp.stat(f.file).catch(() => null);
			if (!st) return;
			const existing = this.#byId.get(f.sessionId);
			const isNew = !existing || !existing.file;
			const prevMtime = existing?.mtimeMs ?? 0;
			const nextMtime = Math.max(prevMtime, st.mtimeMs);
			const entry = existing ?? {
				sessionId: f.sessionId,
				title: "",
				cwd: "",
				headerLoaded: false,
				status: "idle",
			};
			entry.file = f.file;
			entry.bucket = f.bucket;
			entry.createdAt = entry.createdAt || f.createdAt;
			entry.mtimeMs = nextMtime;
			entry.updatedAt = new Date(entry.mtimeMs).toISOString();
			this.#byId.set(f.sessionId, entry);
			if (isNew || nextMtime !== prevMtime) {
				anyChanged = true;
			}
		});
		if (anyChanged) this.#sorted = null;
		if (initial) {
			const top = this.list().slice(0, this.#headerPriorityCount);
			await mapLimit(top, 32, (entry) => this.loadHeader(entry, 65536));
		}
		return anyChanged;
	}

	async #loadHeadersInBackground() {
		if (this.#headerQueueRunning) return;
		this.#headerQueueRunning = true;
		try {
			const pending = this.list()
				.slice(0, this.#headerBackgroundCount)
				.filter((e) => !e.headerLoaded);
			if (pending.length === 0) return;
			await mapLimit(pending, 16, (entry) => this.loadHeader(entry, 16384));
			this.#onChanged();
		} finally {
			this.#headerQueueRunning = false;
		}
	}

	async loadHeader(entry, maxBytes = 65536) {
		if (entry.headerLoaded || !entry.file) return entry;
		const header = await readSessionHeader(entry.file, maxBytes, this.#fsp);
		entry.headerLoaded = true;
		if (header) {
			if (header.cwd) entry.cwd = header.cwd;
			const override = this.#getTitleOverride(entry.sessionId);
			entry.title = override || header.title || firstLine(header.firstUserText) || entry.title;
		}
		return entry;
	}

	list() {
		if (!this.#sorted) {
			this.#sorted = Array.from(this.#byId.values()).sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
		}
		return this.#sorted;
	}

	get(sessionId) {
		return this.#byId.get(sessionId);
	}

	async resolve(sessionId) {
		await this.ensureInitialScan();
		let entry = this.#byId.get(sessionId);
		if (!entry) {
			await this.#scan(true);
			entry = this.#byId.get(sessionId);
		}
		if (entry) await this.loadHeader(entry);
		return entry ?? null;
	}

	upsertLive(info) {
		const existing = this.#byId.get(info.sessionId);
		const now = Date.now();
		const entry = existing ?? {
			sessionId: info.sessionId,
			file: null,
			bucket: "",
			headerLoaded: true,
			createdAt: new Date(now).toISOString(),
			status: "idle",
		};
		if (info.cwd) entry.cwd = info.cwd;
		if (info.title !== undefined) entry.title = info.title;
		if (info.projectId) entry.projectId = info.projectId;
		entry.mtimeMs = now;
		entry.updatedAt = new Date(now).toISOString();
		this.#byId.set(info.sessionId, entry);
		this.#sorted = null;
		return entry;
	}

	touch(sessionId) {
		const entry = this.#byId.get(sessionId);
		if (!entry) return;
		entry.mtimeMs = Date.now();
		entry.updatedAt = new Date(entry.mtimeMs).toISOString();
		this.#sorted = null;
	}

	setTitle(sessionId, title) {
		const entry = this.#byId.get(sessionId);
		if (entry) entry.title = title;
	}

	setStatus(sessionId, status) {
		const entry = this.#byId.get(sessionId);
		if (entry) entry.status = status;
	}

	remove(sessionId) {
		this.#byId.delete(sessionId);
		this.#sorted = null;
	}
}

// ─── D-16: Timeline delta emitter ────────────────────────────────────────────

function extractThoughtText(item) {
	if (typeof item?.thoughtText === "string") return item.thoughtText;
	if (typeof item?.thought === "string") return item.thought;
	return "";
}

function computeItemMetaSignature(item) {
	const copy = { ...item };
	delete copy.text;
	delete copy.thoughtText;
	delete copy.thought;
	return JSON.stringify(copy);
}

function snapshotTimelineItem(item) {
	return {
		text: typeof item?.text === "string" ? item.text : "",
		thought: extractThoughtText(item),
		meta: computeItemMetaSignature(item),
	};
}

export function flushTimelineEmitForRuntime(rt, broadcastFn) {
	rt.emitTimer = null;
	if (!rt.pendingEmit || rt.pendingEmit.size === 0) return;
	if (!rt.emittedSnapshots) rt.emittedSnapshots = new Map();
	const pendingItems = Array.from(rt.pendingEmit.values());
	rt.pendingEmit.clear();

	const upsertItems = [];
	const appendPayloads = [];

	for (const item of pendingItems) {
		const prev = rt.emittedSnapshots.get(item.id);
		const curr = snapshotTimelineItem(item);
		if (prev && prev.meta === curr.meta) {
			const textGrewOnly =
				curr.thought === prev.thought &&
				curr.text.length > prev.text.length &&
				curr.text.startsWith(prev.text);
			const thoughtGrewOnly =
				curr.text === prev.text &&
				curr.thought.length > prev.thought.length &&
				curr.thought.startsWith(prev.thought);
			if (textGrewOnly) {
				appendPayloads.push({
					sessionId: rt.sessionId,
					kind: "append",
					id: item.id,
					field: "text",
					value: curr.text.slice(prev.text.length),
				});
				rt.emittedSnapshots.set(item.id, curr);
				continue;
			}
			if (thoughtGrewOnly) {
				appendPayloads.push({
					sessionId: rt.sessionId,
					kind: "append",
					id: item.id,
					field: "thought",
					value: curr.thought.slice(prev.thought.length),
				});
				rt.emittedSnapshots.set(item.id, curr);
				continue;
			}
		}
		upsertItems.push({ ...item });
		rt.emittedSnapshots.set(item.id, curr);
	}

	if (upsertItems.length > 0) {
		broadcastFn("timeline-update", { sessionId: rt.sessionId, op: "upsert", items: upsertItems });
	}
	for (const appendPayload of appendPayloads) {
		broadcastFn("timeline-update", appendPayload);
	}
}

export function queueItemEmitForRuntime(rt, item, broadcastFn, delayMs = 33) {
	if (rt.replaying) return;
	rt.pendingEmit.set(item.id, item);
	if (!rt.emitTimer) {
		rt.emitTimer = setTimeout(() => flushTimelineEmitForRuntime(rt, broadcastFn), delayMs);
	}
}

export function emitTimelineResetForRuntime(rt, broadcastFn) {
	if (rt.emitTimer) {
		clearTimeout(rt.emitTimer);
		rt.emitTimer = null;
	}
	rt.pendingEmit.clear();
	rt.emittedSnapshots = new Map();
	for (const item of rt.timeline) {
		rt.emittedSnapshots.set(item.id, snapshotTimelineItem(item));
	}
	broadcastFn("timeline-update", { sessionId: rt.sessionId, op: "reset", timeline: rt.timeline });
}

export function resetTimelineState(rt) {
	rt.timeline = [];
	rt.itemIndex = new Map();
	rt.toolItems = new Map();
	rt.emittedSnapshots = new Map();
	rt.currentAssistantId = null;
	rt.currentUserId = null;
	rt.currentPlanId = null;
}

// ─── D-15 & D-16: TerminalManager ────────────────────────────────────────────

const DEFAULT_PTY_HELPER_PY = `
import os, pty, sys, select, fcntl, termios, struct
argv = sys.argv[1:] or ["/bin/bash", "-i"]
cols = int(os.environ.get("OMP_PTY_COLS", "120")); rows = int(os.environ.get("OMP_PTY_ROWS", "32"))
pid, fd = pty.fork()
if pid == 0:
    os.environ.pop("OMP_PTY_COLS", None); os.environ.pop("OMP_PTY_ROWS", None)
    try:
        os.execvp(argv[0], argv)
    finally:
        os._exit(127)
def setsize(r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass
def write_all(target, data):
    while data:
        n = os.write(target, data)
        data = data[n:]
setsize(rows, cols)
watch = [fd, 0, 3]
ctl_buf = b""
while True:
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if not data:
            break
        write_all(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            watch.remove(0)
        else:
            write_all(fd, data)
    if 3 in ready:
        data = os.read(3, 4096)
        if not data:
            watch.remove(3)
        else:
            ctl_buf += data
            while b"\\n" in ctl_buf:
                line, ctl_buf = ctl_buf.split(b"\\n", 1)
                parts = line.split()
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    setsize(int(parts[1]), int(parts[0]))
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

export class TerminalManager {
	#terms = new Map();
	#seq = 0;
	#spawn;
	#broadcast;
	#runtimes;
	#queueItemEmit;
	#homeDir;
	#hasPython3;
	#outputCap;
	#emitIntervalMs;
	#ptyHelperPy;

	constructor({
		spawn: spawnImpl = defaultSpawn,
		broadcast: broadcastImpl = () => {},
		runtimes = new Map(),
		queueItemEmit: queueItemEmitImpl = () => {},
		homeDir = os.homedir(),
		hasPython3 = false,
		outputCap = TERMINAL_TAB_OUTPUT_CAP,
		emitIntervalMs = 30,
		ptyHelperPy = DEFAULT_PTY_HELPER_PY,
	} = {}) {
		this.#spawn = spawnImpl;
		this.#broadcast = broadcastImpl;
		this.#runtimes = runtimes;
		this.#queueItemEmit = queueItemEmitImpl;
		this.#homeDir = homeDir;
		this.#hasPython3 = hasPython3;
		this.#outputCap = outputCap;
		this.#emitIntervalMs = emitIntervalMs;
		this.#ptyHelperPy = ptyHelperPy;
	}

	get(id) {
		return this.#terms.get(id);
	}

	list() {
		return Array.from(this.#terms.values()).map((t) => t.tab);
	}

	#register(id, proc, tab, options) {
		const isAcp = Boolean(options.acp);
		const requestedLimit = typeof options.byteLimit === "number" && options.byteLimit > 0 ? options.byteLimit : 0;
		const effectiveByteLimit = isAcp
			? requestedLimit > 0
				? Math.min(requestedLimit, this.#outputCap)
				: this.#outputCap
			: requestedLimit;
		const term = {
			id,
			proc,
			tab,
			acp: isAcp,
			sessionId: options.sessionId,
			byteLimit: effectiveByteLimit,
			startedAt: Date.now(),
			exitedAt: 0,
			acpOutput: "",
			truncated: false,
			exitStatus: null,
			exit: Promise.withResolvers(),
			decoder: new StringDecoder("utf8"),
			pendingChunk: "",
			emitTimer: null,
			released: false,
			fullEmitted: false,
		};
		this.#terms.set(id, term);
		const onData = (chunk) => this.#append(term, term.decoder.write(chunk));
		proc.stdout?.on("data", onData);
		proc.stderr?.on("data", onData);
		proc.stdin?.on("error", () => {});
		proc.on("error", (err) => {
			this.#append(term, `\r\n[omp-desktop] failed to start: ${errorMessage(err)}\r\n`);
			this.#finish(term, 127, null);
		});
		proc.on("exit", (code, signal) => this.#finish(term, code, signal));
		this.#emit(term);
		return term;
	}

	#append(term, text) {
		if (!text) return;
		const tab = term.tab;
		tab.output += text;
		if (tab.output.length > this.#outputCap) {
			tab.output = tab.output.slice(tab.output.length - this.#outputCap);
		}
		if (term.acp) {
			term.acpOutput += text;
			if (term.byteLimit > 0 && Buffer.byteLength(term.acpOutput, "utf8") > term.byteLimit) {
				const buf = Buffer.from(term.acpOutput, "utf8");
				let start = buf.length - term.byteLimit;
				// Never split a UTF-8 code point: skip continuation bytes.
				while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
				term.acpOutput = buf.subarray(start).toString("utf8");
				term.truncated = true;
			}
		}
		if (term.released) return;
		term.pendingChunk += text;
		if (!term.emitTimer) {
			term.emitTimer = setTimeout(() => this.#emit(term), this.#emitIntervalMs);
		}
	}

	#emit(term) {
		if (term.emitTimer) {
			clearTimeout(term.emitTimer);
			term.emitTimer = null;
		}
		if (term.released) {
			term.pendingChunk = "";
			return;
		}
		const chunk = term.pendingChunk;
		term.pendingChunk = "";
		if (!term.fullEmitted) {
			term.fullEmitted = true;
			this.#broadcast("terminal-update", { id: term.id, data: chunk || undefined, tab: { ...term.tab } });
			return;
		}
		if (chunk) {
			this.#broadcast("terminal-update", { kind: "terminal-append", id: term.id, chunk });
		}
	}

	#finish(term, code, signal) {
		if (term.exitStatus) return;
		const tail = term.decoder.end();
		if (tail) this.#append(term, tail);
		term.exitStatus = { exitCode: typeof code === "number" ? code : null, signal: signal ?? null };
		term.exitedAt = Date.now();
		term.tab.isRunning = false;
		term.tab.exitCode = term.exitStatus.exitCode;
		term.exit.resolve(term.exitStatus);
		if (term.released) {
			if (term.emitTimer) {
				clearTimeout(term.emitTimer);
				term.emitTimer = null;
			}
			term.pendingChunk = "";
			this.#terms.delete(term.id);
		} else {
			this.#emit(term);
		}
		if (term.acp) {
			// Refresh tool cards that stream this terminal.
			for (const rt of this.#runtimes.values()) {
				for (const item of rt.toolItems.values()) {
					if (item.terminalId === term.id) {
						item.outputText = term.acpOutput;
						this.#queueItemEmit(rt, item);
					}
				}
			}
		}
	}

	createInteractive({ cwd, title, command } = {}) {
		const id = `term-${++this.#seq}-${crypto.randomBytes(2).toString("hex")}`;
		const expanded = cwd ? expandHome(cwd, this.#homeDir) : "";
		const targetCwd = expanded && fs.existsSync(expanded) ? path.resolve(expanded) : this.#homeDir;
		const userShell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/bash";
		const argv = command
			? [userShell, "-i", "-c", `${command}; exec ${shellQuote(userShell)} -i`]
			: [userShell, "-i"];
		const env = {
			...process.env,
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			OMP_DESKTOP_TERMINAL: "1",
			OMP_PTY_COLS: "120",
			OMP_PTY_ROWS: "32",
		};
		let proc;
		if (this.#hasPython3) {
			proc = this.#spawn("python3", ["-c", this.#ptyHelperPy, ...argv], {
				cwd: targetCwd,
				env,
				stdio: ["pipe", "pipe", "pipe", "pipe"],
				detached: true,
			});
		} else {
			proc = this.#spawn("script", ["-qfc", argv.map(shellQuote).join(" "), "/dev/null"], {
				cwd: targetCwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
				detached: true,
			});
		}
		const tab = {
			id,
			title: title || (command ? firstLine(command, 40) : path.basename(userShell)),
			cwd: targetCwd,
			output: "",
			isRunning: true,
			exitCode: null,
			isAcpOwned: false,
		};
		this.#register(id, proc, tab, { acp: false });
		return tab;
	}

	createAcp(params) {
		const id = `acp-term-${++this.#seq}-${crypto.randomBytes(2).toString("hex")}`;
		const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
		const rt = sessionId ? this.#runtimes.get(sessionId) : undefined;
		const env = { ...process.env };
		for (const entry of Array.isArray(params?.env) ? params.env : []) {
			if (isObject(entry) && typeof entry.name === "string") env[entry.name] = String(entry.value ?? "");
		}
		const requestedCwd = typeof params?.cwd === "string" ? expandHome(params.cwd, this.#homeDir) : "";
		const cwd =
			requestedCwd && fs.existsSync(requestedCwd)
				? requestedCwd
				: rt?.cwd && fs.existsSync(rt.cwd)
					? rt.cwd
					: this.#homeDir;
		const command = String(params?.command ?? "");
		const args = Array.isArray(params?.args) ? params.args.map(String) : [];
		const proc =
			args.length > 0
				? this.#spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true })
				: this.#spawn("/bin/bash", ["-c", command], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		const tab = {
			id,
			title: firstLine([command, ...args].join(" "), 60) || "ACP terminal",
			cwd,
			output: "",
			isRunning: true,
			exitCode: null,
			isAcpOwned: true,
		};
		this.#register(id, proc, tab, {
			acp: true,
			sessionId,
			byteLimit: typeof params?.outputByteLimit === "number" ? params.outputByteLimit : 0,
		});
		return { terminalId: id };
	}

	write(id, data) {
		const term = this.#terms.get(id);
		if (!term || !term.proc.stdin || term.exitStatus) return;
		term.proc.stdin.write(String(data));
	}

	resize(id, cols, rows) {
		const term = this.#terms.get(id);
		if (!term || term.exitStatus) return;
		const ctl = term.proc.stdio?.[3];
		if (ctl && typeof ctl.write === "function") {
			const c = Math.max(2, Math.min(1000, Math.floor(Number(cols) || 80)));
			const r = Math.max(1, Math.min(500, Math.floor(Number(rows) || 24)));
			ctl.write(`${c} ${r}\n`);
		}
	}

	#signal(term, sig) {
		if (!term.proc.pid) {
			try {
				term.proc.kill?.(sig);
			} catch {
				// already gone
			}
			return;
		}
		try {
			process.kill(-term.proc.pid, sig);
		} catch {
			try {
				term.proc.kill(sig);
			} catch {
				// already gone
			}
		}
	}

	kill(id) {
		const term = this.#terms.get(id);
		if (!term) return;
		if (!term.exitStatus) {
			this.#signal(term, "SIGTERM");
			setTimeout(() => {
				if (!term.exitStatus) this.#signal(term, "SIGKILL");
			}, 2000).unref?.();
		}
	}

	/** Kills a running terminal, or removes an exited tab from the list. */
	killOrRemove(id) {
		const term = this.#terms.get(id);
		if (!term) return;
		if (term.exitStatus) {
			this.#terms.delete(id);
			this.#broadcast("terminal-removed", { id });
			return;
		}
		this.kill(id);
	}

	output(id) {
		const term = this.#terms.get(id);
		if (!term) throw Object.assign(new Error(`Unknown terminal: ${id}`), { code: -32602 });
		return { output: term.acpOutput, truncated: term.truncated, exitStatus: term.exitStatus };
	}

	async waitForExit(id) {
		const term = this.#terms.get(id);
		if (!term) throw Object.assign(new Error(`Unknown terminal: ${id}`), { code: -32602 });
		const status = await term.exit.promise;
		return { exitCode: status.exitCode, signal: status.signal };
	}

	release(id) {
		const term = this.#terms.get(id);
		if (!term) return {};
		term.released = true;
		if (term.emitTimer) {
			clearTimeout(term.emitTimer);
			term.emitTimer = null;
		}
		term.pendingChunk = "";
		this.kill(id);
		this.#terms.delete(id);
		this.#broadcast("terminal-removed", { id });
		return {};
	}

	killAll() {
		for (const term of this.#terms.values()) {
			if (!term.exitStatus) this.#signal(term, "SIGTERM");
		}
	}
}

// ─── D-14: Safe session rename fallback (never rewrites JSONL wholesale) ─────

function fitTitleIntoFixedSlot(title, updatedAt, targetBytes) {
	const codePoints = [...String(title)];
	let low = 0;
	let high = codePoints.length;
	let best = null;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const candidate = codePoints.slice(0, mid).join("");
		const unpadded = JSON.stringify({
			type: "title",
			v: 1,
			title: candidate,
			source: "user",
			updatedAt,
			pad: "",
		});
		const len = Buffer.byteLength(unpadded, "utf8");
		if (len <= targetBytes) {
			best = { candidate, len };
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	if (!best) return null;
	const padded = JSON.stringify({
		type: "title",
		v: 1,
		title: best.candidate,
		source: "user",
		updatedAt,
		pad: " ".repeat(targetBytes - best.len),
	});
	const buf = Buffer.from(padded, "utf8");
	return buf.length === targetBytes ? { buffer: buf, truncated: best.candidate.length < String(title).length } : null;
}

export async function renameSessionFileSafe(file, title, { fsp: fspImpl = fsp, now = () => new Date() } = {}) {
	if (!file) return false;
	const updatedAt = now().toISOString();
	let handle;
	let fit = null;
	try {
		handle = await fspImpl.open(file, "r+");
		const buf = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
		const head = buf.toString("utf8", 0, bytesRead);
		const newline = head.indexOf("\n");
		if (newline !== -1 && head.startsWith('{"type":"title"')) {
			const oldLength = Buffer.byteLength(head.slice(0, newline), "utf8");
			fit = fitTitleIntoFixedSlot(title, updatedAt, oldLength);
			if (fit) {
				await handle.write(fit.buffer, 0, oldLength, 0);
				if (!fit.truncated) {
					return true;
				}
			}
		}
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => {});
	}

	// Never rewrite the JSONL file wholesale: append a rename entry using O_APPEND
	// so any lines concurrently appended by a live session writer are preserved.
	const entryLine = `${JSON.stringify({
		type: "title_change",
		id: `title-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
		parentId: null,
		timestamp: updatedAt,
		title: String(title),
		source: "user",
	})}\n`;
	await fspImpl.appendFile(file, entryLine, "utf8");
	return true;
}

export async function renameSessionLocalWithIndex(
	sessionId,
	title,
	{ sessionIndex, fsp: fspImpl = fsp, now = () => new Date() } = {},
) {
	const entry = await sessionIndex.resolve(sessionId);
	if (!entry?.file) return false;
	return renameSessionFileSafe(entry.file, title, { fsp: fspImpl, now });
}

// ─── D-20: @ autocomplete file lister (per-window cancel + 5 s cwd cache) ────

export function scoreAndFilterFiles(cwd, collected, queryInput, limitInput) {
	const query = String(queryInput ?? "").toLowerCase();
	const limit = typeof limitInput === "number" ? Math.max(1, Math.min(2000, limitInput)) : 200;
	const scored = [];
	for (const rel of collected) {
		if (!rel) continue;
		const lowerRel = rel.toLowerCase();
		let score = 0;
		if (query) {
			const base = path.basename(lowerRel);
			if (base === query) score = 1000;
			else if (base.startsWith(query)) score = 500;
			else if (base.includes(query)) score = 300;
			else if (lowerRel.includes(query)) score = 100;
			else {
				let qi = 0;
				for (let i = 0; i < lowerRel.length && qi < query.length; i++) if (lowerRel[i] === query[qi]) qi++;
				if (qi < query.length) continue;
				score = 10;
			}
		}
		scored.push({ rel, score: score - rel.length / 1000 });
	}
	scored.sort((a, b) => b.score - a.score);
	return {
		files: scored.slice(0, limit).map(({ rel }) => ({
			path: path.join(cwd, rel),
			relativePath: rel,
			name: path.basename(rel),
		})),
		total: collected.length,
	};
}

export function createFileLister({
	spawn: spawnImpl = defaultSpawn,
	now = () => Date.now(),
	ttlMs = DEFAULT_FILES_CACHE_TTL_MS,
	timeoutMs = 4000,
	getDefaultCwd = () => os.homedir(),
	homeDir = os.homedir(),
} = {}) {
	const activeByWindow = new Map();
	const cacheByCwd = new Map();

	return async function listFilesLocal(params = {}) {
		const windowKey = String(params?.windowId ?? params?.senderId ?? "main");
		const cwd = path.resolve(expandHome(params?.cwd || getDefaultCwd() || homeDir, homeDir));

		const prev = activeByWindow.get(windowKey);
		if (prev) {
			activeByWindow.delete(windowKey);
			prev.cancel();
		}

		const cached = cacheByCwd.get(cwd);
		const startNow = now();
		if (cached && startNow - cached.timestamp < ttlMs) {
			return scoreAndFilterFiles(cwd, cached.files, params?.query, params?.limit);
		}

		const { promise, resolve } = Promise.withResolvers();
		const child = spawnImpl("rg", ["--files", "--hidden", "-g", "!.git"], {
			cwd,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const collected = [];
		let buffer = "";
		let settled = false;
		const active = {
			child,
			cancelled: false,
			timer: null,
			cancel() {
				if (settled) return;
				this.cancelled = true;
				settled = true;
				clearTimeout(this.timer);
				try {
					child.kill("SIGTERM");
				} catch {
					// ignore
				}
				resolve();
			},
		};
		active.timer = setTimeout(() => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
		}, timeoutMs);
		activeByWindow.set(windowKey, active);

		child.stdout?.setEncoding?.("utf8");
		child.stdout?.on("data", (chunk) => {
			buffer += String(chunk);
			let nl = buffer.indexOf("\n");
			while (nl !== -1) {
				collected.push(buffer.slice(0, nl));
				buffer = buffer.slice(nl + 1);
				nl = buffer.indexOf("\n");
			}
			if (collected.length > 50_000) {
				try {
					child.kill("SIGTERM");
				} catch {
					// ignore
				}
			}
		});
		const finish = () => {
			if (buffer.length > 0) {
				collected.push(buffer);
				buffer = "";
			}
			clearTimeout(active.timer);
			if (activeByWindow.get(windowKey) === active) {
				activeByWindow.delete(windowKey);
			}
			if (!settled) {
				settled = true;
				resolve();
			}
		};
		child.on("close", finish);
		child.on("error", finish);

		await promise;
		if (!active.cancelled) {
			cacheByCwd.set(cwd, { files: collected, timestamp: now() });
		}
		return scoreAndFilterFiles(cwd, collected, params?.query, params?.limit);
	};
}

// ─── D-11 / BC-07: Local automations toggle & ext dispatcher ─────────────────

export async function toggleAutomationInStore({ store, listAutomations, homeDir = os.homedir() }, params = {}) {
	const id = String(params?.id ?? params?.automation?.id ?? "").trim();
	if (!id) {
		return { success: false, error: "Automation id is required" };
	}
	const currentList = Array.isArray(store.data?.automations) ? [...store.data.automations] : [];
	let existing = currentList.find((a) => a && a.id === id);
	if (!existing && typeof listAutomations === "function") {
		const listed = await listAutomations();
		const all = Array.isArray(listed?.automations) ? listed.automations : [];
		existing = all.find((a) => a && a.id === id);
	}
	const enabled =
		typeof params?.enabled === "boolean"
			? params.enabled
			: typeof params?.automation?.enabled === "boolean"
				? params.automation.enabled
				: !(existing?.enabled ?? false);
	const updated = existing
		? { ...existing, enabled }
		: {
				id,
				name: String(params?.name ?? id),
				description: typeof params?.description === "string" ? params.description : undefined,
				schedule: String(params?.schedule ?? "daily"),
				cwd: path.resolve(expandHome(String(params?.cwd || store.data?.activeCwd || homeDir), homeDir)),
				model: String(params?.model ?? ""),
				effort: String(params?.effort ?? "auto"),
				prompt: String(params?.prompt ?? ""),
				enabled,
				lastStatus: "idle",
			};
	const idx = currentList.findIndex((a) => a && a.id === id);
	if (idx >= 0) {
		currentList[idx] = updated;
	} else {
		currentList.push(updated);
	}
	store.update({ automations: currentList });
	const listed = typeof listAutomations === "function" ? await listAutomations() : { automations: currentList };
	return {
		success: true,
		automation: updated,
		automations: Array.isArray(listed?.automations) ? listed.automations : currentList,
	};
}

export async function dispatchLocalOrAcpExt({
	method,
	params = {},
	localExt,
	localFirst,
	acp,
	isMethodNotFound,
}) {
	const safeParams = isObject(params) ? params : {};
	const local = localExt[method];
	if (local && localFirst.has(method)) {
		try {
			return await local(safeParams);
		} catch (err) {
			return { success: false, error: errorMessage(err) };
		}
	}
	try {
		if (acp.isUnsupported(method)) throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
		const result = await acp.request(method, safeParams, 120_000);
		return result ?? {};
	} catch (err) {
		if (isMethodNotFound(err)) acp.markUnsupported(method);
		if (local) {
			try {
				return await local(safeParams);
			} catch (localErr) {
				return { success: false, error: errorMessage(localErr) };
			}
		}
		return { unsupported: true, method, error: errorMessage(err) };
	}
}
