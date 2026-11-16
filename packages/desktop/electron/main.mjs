// omp Desktop — Electron main process.
// Hosts the desktop interface and bridges it to `omp acp` (Agent Client Protocol, ndJSON over stdio).
// Every OmpDesktopBridge method (src/types.ts) is served over Electron IPC ("omp-desktop:invoke") and over a
// loopback HTTP/SSE server (port recorded in ~/.omp/agent/desktop-server.json) for plain browser clients.

import {
	clipboard,
	contentTracing,
	BrowserWindow,
	Menu,
	Notification,
	app,
	dialog,
	ipcMain,
	nativeImage,
	nativeTheme,
	screen,
	shell,
} from "electron";
import { execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { registerCouncil } from "./council-main.mjs";
import { applyModeUpdate, bootstrapModes } from "./mode-state.mjs";
import {
	backgroundSessionRows,
	completeQueuedTransfer,
	dispatchQueuedMultitask,
	planParentDeletion,
	restoreBackgroundAssociations,
	settlePromptResponse,
	settleBackgroundRequestItem,
	startBackgroundRequest,
} from "./multitask-interaction.mjs";
import { normalizeEnterWhileBusy, ompCapabilities, routePrompt } from "./prompt-routing.mjs";

// ─── Paths & constants ────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const INDEX_HTML = path.join(DESKTOP_ROOT, "index.html");
const DIST_DIR = path.join(DESKTOP_ROOT, "dist");
const MAIN_PRELOAD = path.join(__dirname, "preload.cjs");
const BROWSER_PRELOAD = path.join(__dirname, "browser-page-preload.cjs");

const HOME = os.homedir();
// Same agent dir omp itself uses: PI_CODING_AGENT_DIR wins, else ~/.omp/agent.
const OMP_AGENT_DIR = process.env.PI_CODING_AGENT_DIR
	? path.resolve(process.env.PI_CODING_AGENT_DIR)
	: path.join(HOME, ".omp", "agent");
const SESSIONS_DIR = path.join(OMP_AGENT_DIR, "sessions");
const STATE_FILE = path.join(OMP_AGENT_DIR, "desktop-state.json");
const SERVER_FILE = path.join(OMP_AGENT_DIR, "desktop-server.json");
const OMP_CONFIG_FILE = path.join(OMP_AGENT_DIR, "config.yml");
const CODEX_GLOBAL_STATE = path.join(HOME, ".codex", ".codex-global-state.json");
const CODEX_DEV_DB = path.join(HOME, ".codex", "sqlite", "codex-dev.db");
const CODEX_STATE_DB = path.join(HOME, ".codex", "state_5.sqlite");
const RELAY_TSV = path.join(path.dirname(OMP_AGENT_DIR), "browser-relay", "profiles.tsv");
const OMP_CHROME_PROFILE_BIN = path.join(HOME, ".local", "bin", "omp-chrome-profile");
const SYSTEMD_USER_DIR = path.join(HOME, ".config", "systemd", "user");
const OMP_BIN = process.env.OMP_ACP_BIN || path.join(HOME, ".local/bin/omp");
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8")).version;
const APP_SESSION_ID = crypto.randomUUID();

const TERMINAL_TAB_OUTPUT_CAP = 256 * 1024;
const RECENT_SESSIONS_LIMIT = 80;
const PROJECT_THREADS_LIMIT = 25;
const HEADER_PRIORITY_COUNT = 400;
const HEADER_BACKGROUND_COUNT = 3000;

const HAS_PYTHON3 = ["/usr/bin/python3", "/usr/local/bin/python3", "/bin/python3"].some(p => fs.existsSync(p));
const DRAG_ICON = nativeImage.createFromDataURL(
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
);

// ─── Chromium switches (must run before `ready`) ──────────────────────────────

if (process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland") {
	if (!app.commandLine.hasSwitch("ozone-platform")) {
		app.commandLine.appendSwitch("ozone-platform", "wayland");
	}
	app.commandLine.appendSwitch("enable-features", "WaylandWindowDecorations");
	app.commandLine.appendSwitch("enable-wayland-ime");
}
app.setName("omp-desktop");
// Wayland app_id / X11 WM_CLASS of every window come from the desktop name (CHROME_DESKTOP, ".desktop" stripped),
// not from setName: without it Hyprland sees "electron", and the council computer-use deny (class omp-desktop,
// spec A12) would not match. Must run before the first BrowserWindow.
app.setDesktopName("omp-desktop.desktop");

if (!app.requestSingleInstanceLock()) {
	app.quit();
}

// ─── Small utilities ──────────────────────────────────────────────────────────

let idCounter = 0;
function genId(prefix) {
	idCounter += 1;
	return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function uuidv7() {
	const bytes = crypto.randomBytes(16);
	const ts = BigInt(Date.now());
	for (let i = 0; i < 6; i++) {
		bytes[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x70;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expandHome(p) {
	if (typeof p !== "string" || p.length === 0) return p;
	if (p === "~") return HOME;
	if (p.startsWith("~/")) return path.join(HOME, p.slice(2));
	return p;
}

function errorMessage(err) {
	if (err instanceof Error) return err.message;
	if (isObject(err) && typeof err.message === "string") return err.message;
	return String(err);
}

function delay(ms) {
	const { promise, resolve } = Promise.withResolvers();
	setTimeout(resolve, ms);
	return promise;
}

async function pathExists(p) {
	try {
		await fsp.access(p);
		return true;
	} catch {
		return false;
	}
}

async function readJsonFile(file, fallback) {
	try {
		return JSON.parse(await fsp.readFile(file, "utf8"));
	} catch {
		return fallback;
	}
}

async function writeFileAtomic(file, content) {
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fsp.writeFile(tmp, content, "utf8");
	await fsp.rename(tmp, file);
}

/** Runs a binary and resolves with its exit code and output; never rejects. */
function run(cmd, args, options = {}) {
	const { promise, resolve } = Promise.withResolvers();
	const child = execFile(
		cmd,
		args,
		{
			cwd: options.cwd,
			env: options.env ?? process.env,
			timeout: options.timeout ?? 0,
			maxBuffer: options.maxBuffer ?? 128 * 1024 * 1024,
			encoding: "utf8",
		},
		(err, stdout, stderr) => {
			let code = 0;
			if (err) code = typeof err.code === "number" ? err.code : 1;
			resolve({
				code,
				stdout: stdout ?? "",
				stderr: stderr ?? (err && typeof err.code !== "number" ? errorMessage(err) : ""),
			});
		},
	);
	if (options.input !== undefined && child.stdin) {
		child.stdin.end(options.input);
	}
	return promise;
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

// ─── Desktop state store (~/.omp/agent/desktop-state.json) ────────────────────

const DEFAULT_UI = {
	theme: "dark",
	sidebarCollapsed: false,
	sidebarWidth: 380,
	rightPanelWidth: 488,
	layoutMode: "split",
	paneMode: "work",
};

class DesktopStateStore {
	#data = null;
	#saveTimer = null;

	get data() {
		return this.#data;
	}

	async load() {
		const raw = await readJsonFile(STATE_FILE, null);
		const data = isObject(raw) ? raw : {};
		data.version = 1;
		data.ui = { ...DEFAULT_UI, ...(isObject(data.ui) ? data.ui : {}) };
		data.projects = Array.isArray(data.projects) ? data.projects : [];
		data.pinnedSessionIds = Array.isArray(data.pinnedSessionIds) ? data.pinnedSessionIds : [];
		data.pages = Array.isArray(data.pages) ? data.pages : [];
		data.sessionTitles = isObject(data.sessionTitles) ? data.sessionTitles : {};
		data.backgroundSessions = restoreBackgroundAssociations(data.backgroundSessions);
		data.unreadSessionIds = Array.isArray(data.unreadSessionIds) ? data.unreadSessionIds : [];
		data.automations = Array.isArray(data.automations) ? data.automations : [];
		data.approvalMode = ["always-ask", "auto", "yolo"].includes(data.approvalMode) ? data.approvalMode : "yolo";
		data.serviceTier = ["default", "fast", "ultrafast"].includes(data.serviceTier) ? data.serviceTier : "default";
		// Desktop-only preference: "steer" keeps Enter in the running session, "background" restores fork-on-Enter.
		data.multitaskEnterWhileBusy = normalizeEnterWhileBusy(data.multitaskEnterWhileBusy);
		data.activeSessionId = typeof data.activeSessionId === "string" ? data.activeSessionId : "";
		data.activeCwd = typeof data.activeCwd === "string" ? data.activeCwd : "";
		data.defaultModelId = typeof data.defaultModelId === "string" ? data.defaultModelId : "";
		data.defaultThinkingId = typeof data.defaultThinkingId === "string" ? data.defaultThinkingId : "";
		data.lastConfigOptions = Array.isArray(data.lastConfigOptions) ? data.lastConfigOptions : [];
		data.lastCommands = Array.isArray(data.lastCommands) ? data.lastCommands : [];
		this.#data = data;
		if (!data.seeded) {
			data.projects = await seedProjects();
			data.seeded = true;
			if (!data.activeCwd) {
				data.activeCwd = HOME;
			}
			await this.flush();
		}
		return data;
	}

	update(patch) {
		Object.assign(this.#data, patch);
		this.scheduleSave();
	}

	scheduleSave() {
		if (this.#saveTimer) return;
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = null;
			this.flush().catch(err => console.error("[omp-desktop] state save failed:", err));
		}, 250);
	}

	async flush() {
		if (!this.#data) return;
		await writeFileAtomic(STATE_FILE, `${JSON.stringify(this.#data, null, "\t")}\n`);
	}

	flushSync() {
		if (!this.#data) return;
		if (this.#saveTimer) {
			clearTimeout(this.#saveTimer);
			this.#saveTimer = null;
		}
		try {
			fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
			fs.writeFileSync(STATE_FILE, `${JSON.stringify(this.#data, null, "\t")}\n`, "utf8");
		} catch (err) {
			console.error("[omp-desktop] state flush failed:", err);
		}
	}
}

let cachedCodexRecents = [];

function loadCodexCatalogRows() {
	const byThreadId = new Map();
	const recents = [];
	if (!fs.existsSync(CODEX_DEV_DB)) return { byThreadId, recents };
	let db = null;
	try {
		db = new DatabaseSync(CODEX_DEV_DB, { readOnly: true });
		const allRows = db
			.prepare(
				"SELECT thread_id, display_title, cwd, source_updated_at, source_recency_at, project_id FROM local_thread_catalog WHERE display_title IS NOT NULL AND display_title != '' ORDER BY source_recency_at DESC LIMIT 400",
			)
			.all();
		for (const row of allRows) {
			if (!row || typeof row.thread_id !== "string") continue;
			byThreadId.set(row.thread_id, row);
			if (!row.project_id && typeof row.cwd === "string" && row.cwd.length > 0 && recents.length < 40) {
				const tsMs = typeof row.source_updated_at === "number" ? row.source_updated_at * 1000 : Date.now();
				recents.push({
					sessionId: row.thread_id,
					cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : HOME,
					title: String(row.display_title),
					updatedAt: new Date(tsMs).toISOString(),
					unread: false,
					status: "idle",
				});
			}
		}
	} catch (err) {
		console.error("[omp-desktop] loadCodexCatalogRows failed:", err);
	} finally {
		try {
			db?.close();
		} catch {}
	}
	return { byThreadId, recents };
}

async function seedProjects() {
	const projects = [];
	const codex = await readJsonFile(CODEX_GLOBAL_STATE, null);
	const { byThreadId, recents } = loadCodexCatalogRows();
	const unreadSet = new Set();
	if (isObject(codex)) {
		const unreadByIdentity = codex["electron-thread-read-state-v1"]?.unreadByIdentity;
		if (isObject(unreadByIdentity)) {
			for (const hostMap of Object.values(unreadByIdentity)) {
				if (isObject(hostMap)) {
					for (const list of Object.values(hostMap)) {
						if (Array.isArray(list)) {
							for (const id of list) {
								if (typeof id === "string") unreadSet.add(id);
							}
						}
					}
				}
			}
		}
	}
	cachedCodexRecents = recents.map(r => ({ ...r, unread: unreadSet.has(r.sessionId) }));

	if (isObject(codex) && isObject(codex["local-projects"])) {
		const local = codex["local-projects"];
		const atom = isObject(codex["electron-persisted-atom-state"]) ? codex["electron-persisted-atom-state"] : {};
		const pinnedSet = new Set(Array.isArray(codex["pinned-project-ids"]) ? codex["pinned-project-ids"] : []);
		const unifiedOrder = Array.isArray(atom["unified-sidebar-project-order-v1"])
			? atom["unified-sidebar-project-order-v1"].map(entry => String(entry).replace(/^(codex|chatgpt):project:/, ""))
			: Array.isArray(codex["project-order"])
				? codex["project-order"]
				: [];
		const assignments = isObject(codex["thread-project-assignments"]) ? codex["thread-project-assignments"] : {};
		const threadsByProject = new Map();
		for (const [tid, assign] of Object.entries(assignments)) {
			if (!isObject(assign) || typeof assign.projectId !== "string") continue;
			const row = byThreadId.get(tid);
			if (!row || !row.display_title) continue;
			const tsMs = typeof row.source_updated_at === "number" ? row.source_updated_at * 1000 : Date.now();
			const list = threadsByProject.get(assign.projectId) || [];
			list.push({
				sessionId: tid,
				title: String(row.display_title),
				cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : HOME,
				updatedAt: new Date(tsMs).toISOString(),
				unread: unreadSet.has(tid),
				status: "idle",
				recency: Number(row.source_recency_at ?? row.source_updated_at ?? 0),
			});
			threadsByProject.set(assign.projectId, list);
		}

		const seen = new Set();
		for (const id of unifiedOrder) {
			if (pinnedSet.has(id) || seen.has(id) || !isObject(local[id])) continue;
			seen.add(id);
			const project = local[id];
			if (typeof project.name !== "string" || !Array.isArray(project.rootPaths)) continue;
			const expCodex = atom[`sidebar-project-expanded-v1-codex:${id}`];
			const expChat = atom[`sidebar-project-expanded-v1-chatgpt:${id}`];
			const expanded = typeof expCodex === "boolean" ? expCodex : typeof expChat === "boolean" ? expChat : true;
			const projectThreads = (threadsByProject.get(id) || [])
				.sort((a, b) => b.recency - a.recency)
				.map(({ recency: _r, ...rest }) => rest);
			projects.push({
				id: String(project.id),
				name: project.name,
				rootPaths: project.rootPaths.filter(p => typeof p === "string"),
				collapsed: !expanded,
				seededThreads: projectThreads,
				source: "codex",
			});
		}
	}
	return projects;
}

const store = new DesktopStateStore();

// ─── Event broadcasting (Electron IPC + SSE) ─────────────────────────────────

let mainWindow = null;
/** Council section (electron/council-main.mjs); set once IPC is registered. */
let council = null;
const sseClients = new Set();

function broadcast(type, payload) {
	const event = { type, payload };
	if (mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.webContents.send("omp-desktop:event", event);
	}
	if (sseClients.size > 0) {
		const frame = `data: ${JSON.stringify(event)}\n\n`;
		for (const res of sseClients) {
			res.write(frame);
		}
	}
}

// ─── Session index (~/.omp/agent/sessions) ────────────────────────────────────

import {
	SessionIndex,
	TerminalManager,
	createFileLister,
	dispatchLocalOrAcpExt,
	emitTimelineResetForRuntime,
	extractUserText,
	flushTimelineEmitForRuntime,
	parseSessionFileName,
	queueItemEmitForRuntime,
	readSessionHeader,
	renameSessionLocalWithIndex,
	resetTimelineState,
	toggleAutomationInStore,
} from "./lib/main-resources.mjs";

const sessionIndex = new SessionIndex({
	sessionsDir: SESSIONS_DIR,
	fsp,
	getTitleOverride: sessionId => store.data?.sessionTitles?.[sessionId],
	onChanged: () => scheduleBootstrapEmit(),
	headerPriorityCount: HEADER_PRIORITY_COUNT,
	headerBackgroundCount: HEADER_BACKGROUND_COUNT,
});

function isNoiseSession(entry) {
	return typeof entry.bucket === "string" && entry.bucket.startsWith("-tmp-omp-seance");
}

function toSessionInfo(entry) {
	const st = store.data;
	return {
		sessionId: entry.sessionId,
		cwd: entry.cwd || "",
		title: st.sessionTitles[entry.sessionId] || entry.title || "New chat",
		updatedAt: entry.updatedAt || new Date(entry.mtimeMs ?? Date.now()).toISOString(),
		createdAt: entry.createdAt,
		pinned: st.pinnedSessionIds.includes(entry.sessionId),
		unread: st.unreadSessionIds.includes(entry.sessionId),
		status: runtimes.get(entry.sessionId)?.status ?? entry.status ?? "idle",
		projectId: entry.projectId,
	};
}

function sessionMatchesRoots(cwd, roots) {
	if (!cwd) return false;
	for (const root of roots) {
		if (cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`)) return true;
	}
	return false;
}

function ensureCodexRecentsLoaded() {
	if (cachedCodexRecents.length === 0) {
		const { recents } = loadCodexCatalogRows();
		cachedCodexRecents = recents;
	}
	return cachedCodexRecents;
}

function buildProjects() {
	const sessions = sessionIndex.list();
	return store.data.projects.map(project => {
		const threads = Array.isArray(project.seededThreads) ? [...project.seededThreads] : [];
		const seenIds = new Set(threads.map(t => t.sessionId));
		for (const entry of sessions) {
			if (threads.length >= PROJECT_THREADS_LIMIT) break;
			if (entry.projectId === project.id && !seenIds.has(entry.sessionId)) {
				const info = toSessionInfo(entry);
				seenIds.add(info.sessionId);
				threads.unshift({
					sessionId: info.sessionId,
					title: info.title,
					cwd: info.cwd,
					updatedAt: info.updatedAt,
					unread: info.unread,
					status: info.status,
				});
			}
		}
		return {
			id: project.id,
			name: project.name,
			rootPaths: project.rootPaths,
			collapsed: Boolean(project.collapsed),
			badge: project.badge,
			unread: threads.some(t => t.unread),
			threads,
		};
	});
}

function buildRecentSessions() {
	const out = [...ensureCodexRecentsLoaded()];
	const seen = new Set(out.map(s => s.sessionId));
	for (const entry of sessionIndex.list()) {
		if (out.length >= RECENT_SESSIONS_LIMIT) break;
		if (seen.has(entry.sessionId)) continue;
		if (isNoiseSession(entry)) continue;
		if (!entry.headerLoaded && !entry.title) continue;
		seen.add(entry.sessionId);
		out.push(toSessionInfo(entry));
	}
	return out;
}

// ─── Per-session runtime timeline state ───────────────────────────────────────

const runtimes = new Map();
let lastGlobalConfigOptions = [];
let lastGlobalModes = null;
let lastGlobalCommands = [];

/** Remembers the agent's model/thinking/mode catalog so pickers are complete before the first session of a run. */
function setGlobalConfigOptions(options) {
	lastGlobalConfigOptions = options;
	store.update({ lastConfigOptions: options });
}

function setGlobalCommands(commands) {
	lastGlobalCommands = commands;
	store.update({ lastCommands: commands });
}

function getOrCreateRuntime(sessionId, cwd) {
	let rt = runtimes.get(sessionId);
	if (!rt) {
		const entry = sessionIndex.get(sessionId);
		rt = {
			sessionId,
			cwd: cwd || entry?.cwd || store.data?.activeCwd || HOME,
			timeline: [],
			itemIndex: new Map(),
			toolItems: new Map(),
			currentAssistantId: null,
			currentUserId: null,
			currentPlanId: null,
			thinkingStartedAt: 0,
			modes: null,
			configOptions: [],
			availableCommands: [],
			usage: null,
			status: "idle",
			activeTurns: 0,
			acpLoaded: false,
			acpGeneration: -1,
			timelineLoaded: false,
			replaying: false,
			loadPromise: null,
			extendedMode: "default",
			offline: false,
			pendingEmit: new Map(),
			emitTimer: null,
		};
		runtimes.set(sessionId, rt);
	} else if (cwd && !rt.cwd) {
		rt.cwd = cwd;
	}
	return rt;
}

function flushTimelineEmit(rt) {
	flushTimelineEmitForRuntime(rt, broadcast);
}

function queueItemEmit(rt, item) {
	queueItemEmitForRuntime(rt, item, broadcast, 33);
}

function emitTimelineReset(rt) {
	emitTimelineResetForRuntime(rt, broadcast);
}

function pushItem(rt, item) {
	rt.timeline.push(item);
	rt.itemIndex.set(item.id, item);
	queueItemEmit(rt, item);
	return item;
}

function resetTimeline(rt) {
	resetTimelineState(rt);
}

function currentModelOf(rt) {
	const option = findConfigOption(rt?.configOptions?.length ? rt.configOptions : lastGlobalConfigOptions, "model");
	return option?.currentValue;
}

function ensureAssistant(rt, messageId) {
	const current = rt.currentAssistantId ? rt.itemIndex.get(rt.currentAssistantId) : null;
	if (current && (!messageId || !current.messageId || current.messageId === messageId)) {
		if (messageId && !current.messageId) current.messageId = messageId;
		return current;
	}
	if (current) finalizeAssistant(rt);
	const item = {
		kind: "assistant",
		id: genId("assistant"),
		text: "",
		thoughtText: "",
		isThinking: false,
		isStreaming: !rt.replaying,
		model: currentModelOf(rt),
		timestamp: Date.now(),
		messageId: messageId || undefined,
	};
	rt.currentUserId = null;
	rt.currentAssistantId = item.id;
	pushItem(rt, item);
	return item;
}

function finalizeAssistant(rt) {
	const current = rt.currentAssistantId ? rt.itemIndex.get(rt.currentAssistantId) : null;
	if (current) {
		if (current.isThinking) {
			current.isThinking = false;
			if (rt.thinkingStartedAt) current.thoughtDurationMs = Date.now() - rt.thinkingStartedAt;
		}
		current.isStreaming = false;
		queueItemEmit(rt, current);
	}
	rt.currentAssistantId = null;
	rt.thinkingStartedAt = 0;
}

function finalizeAllStreaming(rt) {
	for (const item of rt.timeline) {
		if (item.kind === "assistant") {
			item.isStreaming = false;
			item.isThinking = false;
		} else if (item.kind === "tool_call" && item.status === "in_progress" && rt.activeTurns === 0) {
			item.status = "completed";
		}
	}
	rt.currentAssistantId = null;
}

function contentBlockToText(block) {
	if (!isObject(block)) return "";
	switch (block.type) {
		case "text":
			return typeof block.text === "string" ? block.text : "";
		case "image":
			return `\n![image](data:${block.mimeType};base64,${block.data})\n`;
		case "resource_link":
			return `[${block.title || block.name || block.uri}](${block.uri})`;
		case "resource":
			if (isObject(block.resource) && typeof block.resource.text === "string") return block.resource.text;
			return isObject(block.resource) ? `[${block.resource.uri}]` : "";
		case "audio":
			return "[audio]";
		default:
			return "";
	}
}

const TOOL_KINDS = new Set([
	"read",
	"edit",
	"delete",
	"move",
	"search",
	"execute",
	"think",
	"fetch",
	"switch_mode",
	"other",
]);

function normalizeToolKind(kind, name) {
	if (typeof kind === "string" && TOOL_KINDS.has(kind)) return kind;
	switch (name) {
		case "read":
			return "read";
		case "edit":
		case "write":
			return "edit";
		case "bash":
		case "eval":
			return "execute";
		case "grep":
		case "glob":
		case "find":
			return "search";
		case "web_search":
			return "fetch";
		case "todo":
			return "think";
		default:
			return "other";
	}
}

function mapToolStatus(status) {
	if (status === "completed") return "completed";
	if (status === "failed") return "failed";
	return "in_progress";
}

function applyToolContent(item, content, rawOutput) {
	if (Array.isArray(content)) {
		const texts = [];
		const diffs = [];
		for (const entry of content) {
			if (!isObject(entry)) continue;
			if (entry.type === "content") {
				const text = contentBlockToText(entry.content);
				if (text) texts.push(text);
			} else if (entry.type === "diff" && typeof entry.path === "string") {
				diffs.push({
					path: entry.path,
					oldText: typeof entry.oldText === "string" ? entry.oldText : "",
					newText: typeof entry.newText === "string" ? entry.newText : "",
				});
			} else if (entry.type === "terminal" && typeof entry.terminalId === "string") {
				item.terminalId = entry.terminalId;
			}
		}
		if (texts.length > 0) item.outputText = texts.join("\n");
		if (diffs.length > 0) item.diffs = diffs;
	}
	if (!item.outputText && rawOutput !== undefined && rawOutput !== null) {
		item.outputText = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2);
	}
	if (item.terminalId && !item.outputText) {
		const term = terminals.get(item.terminalId);
		if (term) item.outputText = term.tab.output;
	}
}

function applyToolCallUpdate(rt, update, isInitial) {
	const toolCallId = update.toolCallId;
	if (typeof toolCallId !== "string") return null;
	let item = rt.toolItems.get(toolCallId);
	if (!item) {
		if (rt.currentAssistantId) finalizeAssistant(rt);
		rt.currentUserId = null;
		item = {
			kind: "tool_call",
			id: `tool-${toolCallId}`,
			toolCallId,
			title: update.title || update.name || "Tool call",
			name: update.name || "",
			toolKind: normalizeToolKind(update.kind, update.name),
			status: mapToolStatus(update.status),
			rawInput: isObject(update.rawInput) ? update.rawInput : undefined,
			outputText: "",
			diffs: [],
			startedAt: Date.now(),
		};
		rt.toolItems.set(toolCallId, item);
		rt.timeline.push(item);
		rt.itemIndex.set(item.id, item);
	}
	if (typeof update.title === "string" && update.title) item.title = update.title;
	if (typeof update.name === "string" && update.name) {
		item.name = update.name;
		if (isInitial || !update.kind) item.toolKind = normalizeToolKind(update.kind ?? item.toolKind, update.name);
	}
	if (typeof update.kind === "string") item.toolKind = normalizeToolKind(update.kind, item.name);
	if (update.status) item.status = mapToolStatus(update.status);
	if (isObject(update.rawInput)) item.rawInput = update.rawInput;
	if (Array.isArray(update.locations)) {
		item.locations = update.locations
			.filter(loc => isObject(loc) && typeof loc.path === "string")
			.map(loc => ({ path: loc.path, line: typeof loc.line === "number" ? loc.line : undefined }));
	}
	applyToolContent(item, update.content, update.rawOutput);
	if ((item.status === "completed" || item.status === "failed") && !item.completedAt) {
		item.completedAt = Date.now();
	}
	queueItemEmit(rt, item);
	return item;
}

function configOptionCategory(option) {
	if (option.category === "thought_level" || option.id === "thinking") return "thinking";
	if (option.category === "model" || option.id === "model") return "model";
	if (option.category === "mode" || option.id === "mode") return "mode";
	return option.category || option.id;
}

function findConfigOption(options, kind) {
	if (!Array.isArray(options)) return undefined;
	return options.find(o => isObject(o) && configOptionCategory(o) === kind);
}

import {
	applyCurrentModeUpdate,
	applySessionBootstrap as applySessionBootstrapCore,
	bootstrapStartupSession,
	dispatchPromptOrSteer,
	ensureAcpSessionSerialized,
	findLinkedPlanForElicitation,
	spawnAndInitializeChild,
	transitionSessionMode,
} from "./lib/session-lifecycle.mjs";

function applySessionSetup(rt, response) {
	applySessionBootstrapCore(rt, response, {
		onModes: modes => {
			lastGlobalModes = modes;
		},
		onConfigOptions: options => {
			setGlobalConfigOptions(options);
		},
		onAvailableCommands: commands => {
			setGlobalCommands(commands);
		},
	});
}

const applySessionBootstrap = applySessionSetup;

function handleSessionUpdate(params) {
	if (!isObject(params) || typeof params.sessionId !== "string" || !isObject(params.update)) return;
	const rt = getOrCreateRuntime(params.sessionId);
	const update = params.update;
	if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)) {
		rt.admissionUncertain = false;
		if (rt.queuedTransferToken) rt.queuedAdmissionObserved = true;
		rt.promptAccepted?.();
		rt.promptAccepted = null;
	}
	switch (update.sessionUpdate) {
		case "user_message_chunk": {
			// Live prompts are rendered from the local user item; only replayed history carries user chunks.
			if (!rt.replaying) return;
			finalizeAssistant(rt);
			rt.currentPlanId = null;
			const text = contentBlockToText(update.content);
			const current = rt.currentUserId ? rt.itemIndex.get(rt.currentUserId) : null;
			if (current && (!update.messageId || current.messageId === update.messageId)) {
				current.text += text;
			} else {
				const item = {
					kind: "user",
					id: genId("user"),
					text,
					timestamp: Date.now(),
					messageId: update.messageId || undefined,
				};
				rt.currentUserId = item.id;
				pushItem(rt, item);
			}
			return;
		}
		case "agent_message_chunk": {
			const item = ensureAssistant(rt, update.messageId);
			if (item.isThinking) {
				item.isThinking = false;
				if (rt.thinkingStartedAt) item.thoughtDurationMs = Date.now() - rt.thinkingStartedAt;
			}
			item.text += contentBlockToText(update.content);
			queueItemEmit(rt, item);
			return;
		}
		case "agent_thought_chunk": {
			const item = ensureAssistant(rt, update.messageId);
			if (!item.thoughtText) rt.thinkingStartedAt = Date.now();
			item.isThinking = !rt.replaying;
			item.thoughtText += contentBlockToText(update.content);
			queueItemEmit(rt, item);
			return;
		}
		case "tool_call":
			applyToolCallUpdate(rt, update, true);
			return;
		case "tool_call_update":
			applyToolCallUpdate(rt, update, false);
			return;
		case "plan": {
			let plan = rt.currentPlanId ? rt.itemIndex.get(rt.currentPlanId) : null;
			if (!plan) {
				if (rt.currentAssistantId) finalizeAssistant(rt);
				plan = { kind: "plan", id: genId("plan"), entries: [], timestamp: Date.now() };
				rt.currentPlanId = plan.id;
				rt.timeline.push(plan);
				rt.itemIndex.set(plan.id, plan);
			}
			plan.entries = (Array.isArray(update.entries) ? update.entries : []).filter(isObject).map(entry => ({
				content: String(entry.content ?? ""),
				priority: entry.priority,
				status: ["pending", "in_progress", "completed"].includes(entry.status) ? entry.status : "pending",
			}));
			queueItemEmit(rt, plan);
			return;
		}
		case "current_mode_update":
			applyModeUpdate(rt, update);
			scheduleBootstrapEmit();
			return;
		case "config_option_update":
			if (Array.isArray(update.configOptions)) {
				applyModeUpdate(rt, update);
				setGlobalConfigOptions(update.configOptions);
			}
			scheduleBootstrapEmit();
			return;
		case "available_commands_update":
			if (Array.isArray(update.availableCommands)) {
				rt.availableCommands = update.availableCommands;
				setGlobalCommands(update.availableCommands);
			}
			scheduleBootstrapEmit();
			return;
		case "session_info_update":
			if (typeof update.title === "string" && update.title) {
				rt.title = update.title;
				sessionIndex.setTitle(rt.sessionId, update.title);
			}
			sessionIndex.touch(rt.sessionId);
			scheduleBootstrapEmit();
			return;
		case "usage_update": {
			rt.usage = {
				contextUsed: Number(update.used) || 0,
				contextSize: Number(update.size) || 0,
				costUsd: isObject(update.cost) ? Number(update.cost.amount) || 0 : (rt.usage?.costUsd ?? 0),
			};
			broadcast("usage-update", { sessionId: rt.sessionId, usage: rt.usage });
			return;
		}
		default:
			broadcast("acp-session-update", params);
	}
}

function setSessionStatus(rt, status, extra = {}) {
	rt.status = status;
	sessionIndex.setStatus(rt.sessionId, status);
	broadcast("turn-state", { sessionId: rt.sessionId, status, ...extra });
	scheduleBootstrapEmit();
}

// ─── Permissions & elicitations ───────────────────────────────────────────────

const pendingPermissions = new Map();
const pendingElicitations = new Map();

function pickAutoApproveOption(mode, toolCall, options) {
	const allow = options.find(o => o.kind === "allow_once") ?? options.find(o => o.kind === "allow_always");
	if (!allow) return null;
	if (mode === "yolo") return allow;
	if (mode === "auto") {
		const kind = isObject(toolCall) ? toolCall.kind : undefined;
		if (kind !== "execute" && kind !== "delete" && kind !== "move") return allow;
	}
	return null;
}

function extractCommand(rawInput) {
	if (!isObject(rawInput)) return undefined;
	for (const key of ["command", "cmd", "script", "code"]) {
		if (typeof rawInput[key] === "string") return rawInput[key];
	}
	if (typeof rawInput.path === "string") return rawInput.path;
	return undefined;
}

function notifyIfUnfocused(title, body) {
	if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFocused()) return;
	if (!Notification.isSupported()) return;
	const notification = new Notification({ title, body: firstLine(body, 180), silent: false });
	notification.on("click", () => {
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.show();
			mainWindow.focus();
		}
	});
	notification.show();
}

function handlePermissionRequest(params, rpcId) {
	const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
	const rt = getOrCreateRuntime(sessionId);
	const options = (Array.isArray(params?.options) ? params.options : [])
		.filter(isObject)
		.map(o => ({ optionId: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? "") }));
	const toolCall = isObject(params?.toolCall) ? params.toolCall : {};
	if (typeof toolCall.toolCallId === "string") applyToolCallUpdate(rt, toolCall, false);

	const auto = pickAutoApproveOption(store.data.approvalMode, toolCall, options);
	if (auto) return { outcome: { outcome: "selected", optionId: auto.optionId } };

	const key = String(rpcId);
	const rawInput = isObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
	const item = {
		kind: "approval",
		id: `approval-${key}`,
		requestId: rpcId,
		sessionId,
		toolCallId: typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : "",
		title: toolCall.title || "Permission requested",
		toolName: toolCall.name || toolCall.kind || undefined,
		command: extractCommand(rawInput),
		cwd: typeof rawInput?.cwd === "string" ? rawInput.cwd : rt.cwd,
		rawInput,
		options,
		timestamp: Date.now(),
	};
	if (rt.currentAssistantId) finalizeAssistant(rt);
	pushItem(rt, item);
	const { promise, resolve } = Promise.withResolvers();
	pendingPermissions.set(key, { resolve, item, sessionId });
	setSessionStatus(rt, "approval");
	broadcast("permission-request", { sessionId, item });
	notifyIfUnfocused("omp needs approval", item.command || item.title);
	return promise;
}

function resolvePermission(key, optionId) {
	const pending = pendingPermissions.get(key);
	if (!pending) return false;
	pendingPermissions.delete(key);
	pending.item.resolvedOptionId = optionId;
	pending.resolve(
		optionId === "cancelled" ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId } },
	);
	const rt = getOrCreateRuntime(pending.sessionId);
	queueItemEmit(rt, pending.item);
	if (rt.status === "approval" && !hasPendingFor(pending.sessionId)) {
		setSessionStatus(rt, rt.activeTurns > 0 ? "running" : "idle");
	}
	return true;
}

function hasPendingFor(sessionId) {
	for (const p of pendingPermissions.values()) if (p.sessionId === sessionId) return true;
	for (const p of pendingElicitations.values()) if (p.sessionId === sessionId) return true;
	return false;
}

function handleElicitation(params, rpcId) {
	const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
	const rt = getOrCreateRuntime(sessionId);
	const key = String(rpcId);
	const url = typeof params?.url === "string" ? params.url : "";
	if (params?.mode === "url" && url) {
		shell.openExternal(url).catch(() => {});
	}
	const message = String(params?.message ?? "");
	const item = {
		kind: "elicitation",
		id: `elicitation-${key}`,
		requestId: rpcId,
		sessionId,
		message: url ? `${message}\n\n${url}` : message,
		requestedSchema: isObject(params?.requestedSchema)
			? params.requestedSchema
			: url
				? { type: "object", properties: {}, url }
				: undefined,
		timestamp: Date.now(),
	};
	const linkedPlan = findLinkedPlanForElicitation(rt.timeline, params, rpcId, message);
	if (linkedPlan) {
		queueItemEmit(rt, linkedPlan);
	}
	if (rt.currentAssistantId) finalizeAssistant(rt);
	pushItem(rt, item);
	const { promise, resolve } = Promise.withResolvers();
	pendingElicitations.set(key, { resolve, item, sessionId, linkedPlan });
	setSessionStatus(rt, "approval");
	broadcast("elicitation-request", { sessionId, item });
	notifyIfUnfocused("omp has a question", message);
	return promise;
}

function resolveElicitation(key, action, content) {
	const pending = pendingElicitations.get(key);
	if (!pending) return false;
	pendingElicitations.delete(key);
	pending.item.resolvedAction = action;
	if (content) pending.item.resolvedContent = content;
	pending.resolve(action === "accept" ? { action, content: content ?? {} } : { action });
	const rt = getOrCreateRuntime(pending.sessionId);
	queueItemEmit(rt, pending.item);
	if (pending.linkedPlan) {
		const values = content ? Object.values(content) : [];
		pending.linkedPlan.resolvedChoice = values.length > 0 ? values.map(v => String(v)).join(", ") : action;
		queueItemEmit(rt, pending.linkedPlan);
	}
	if (rt.status === "approval" && !hasPendingFor(pending.sessionId)) {
		setSessionStatus(rt, rt.activeTurns > 0 ? "running" : "idle");
	}
	return true;
}

function cancelPendingForSession(sessionId) {
	for (const [key, p] of Array.from(pendingPermissions.entries())) {
		if (p.sessionId === sessionId) resolvePermission(key, "cancelled");
	}
	for (const [key, p] of Array.from(pendingElicitations.entries())) {
		if (p.sessionId === sessionId) resolveElicitation(key, "cancel");
	}
}

// ─── Terminals: interactive PTY tabs + ACP client terminals ──────────────────

const terminals = new TerminalManager({
	spawn,
	broadcast,
	runtimes,
	queueItemEmit,
	homeDir: HOME,
	hasPython3: HAS_PYTHON3,
	outputCap: TERMINAL_TAB_OUTPUT_CAP,
});

// ─── ACP client (omp acp over ndJSON stdio) ───────────────────────────────────

function isMethodNotFound(err) {
	if (!err) return false;
	if (err.code === -32601) return true;
	// omp reports unregistered ext methods as -32603 with `data.details: "Unknown ACP ext method: …"`.
	const details = isObject(err.data) && typeof err.data.details === "string" ? err.data.details : "";
	return /method not found|unknown acp ext method|unknown method/i.test(`${errorMessage(err)} ${details}`);
}

class OmpAcpClient {
	#proc = null;
	#buffer = "";
	#nextId = 1;
	#pending = new Map();
	#handlers;
	#initPromise = null;
	#restartDelay = 500;
	#restartTimer = null;
	#stopped = false;
	#unsupported = new Set();
	stderrTail = "";
	initializeResult = null;
	connected = false;
	pid = undefined;
	generation = 0;
	lastError = "";

	constructor(handlers) {
		this.#handlers = handlers;
	}

	isUnsupported(method) {
		return this.#unsupported.has(method);
	}

	markUnsupported(method) {
		this.#unsupported.add(method);
	}

	ensureReady() {
		if (this.connected && this.#proc) return Promise.resolve();
		if (this.#stopped) return Promise.reject(new Error("omp acp client stopped"));
		if (!this.#initPromise) {
			this.#initPromise = this.#spawnAndInitialize().finally(() => {
				this.#initPromise = null;
			});
		}
		return this.#initPromise;
	}

	async #spawnAndInitialize() {
		const { result } = await spawnAndInitializeChild({
			spawnFn: () => {
				const proc = spawn(OMP_BIN, ["acp"], {
					stdio: ["pipe", "pipe", "pipe"],
					cwd: HOME,
					env: { ...process.env, OMP_DESKTOP: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
				});
				this.#proc = proc;
				this.#buffer = "";
				this.pid = proc.pid;
				this.generation += 1;
				this.#unsupported.clear();
				proc.stdout.setEncoding("utf8");
				proc.stdout.on("data", chunk => this.#onData(proc, chunk));
				proc.stderr.setEncoding("utf8");
				proc.stderr.on("data", chunk => {
					this.stderrTail = (this.stderrTail + chunk).slice(-16000);
				});
				proc.stdin.on("error", () => {});
				proc.on("error", err => this.#onExit(proc, null, null, err));
				proc.on("exit", (code, signal) => this.#onExit(proc, code, signal));
				return proc;
			},
			rawRequest: (method, params, timeoutMs) => this.#rawRequest(method, params, timeoutMs),
			onExitCleanup: (proc, err) => {
				if (this.#proc === proc) {
					this.#onExit(proc, null, "SIGTERM", err);
				}
			},
			initializeParams: {
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: true,
					elicitation: { form: {} },
					auth: { terminal: true },
				},
				clientInfo: { name: "omp-desktop", version: APP_VERSION },
			},
			timeoutMs: 120_000,
		});
		this.initializeResult = result;
		this.connected = true;
		this.lastError = "";
		this.#restartDelay = 500;
		this.#handlers.onStatusChange();
	}

	#onExit(proc, code, signal, err) {
		if (proc !== this.#proc) return;
		this.#proc = null;
		this.connected = false;
		this.pid = undefined;
		this.lastError = err
			? errorMessage(err)
			: `omp acp exited (code ${code ?? "null"}, signal ${signal ?? "none"})${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").slice(-3).join(" | ")}` : ""}`;
		const failure = new Error(this.lastError);
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(failure);
		}
		this.#pending.clear();
		this.#handlers.onExit();
		this.#handlers.onStatusChange();
		if (!this.#stopped && !this.#restartTimer) {
			const wait = this.#restartDelay;
			this.#restartDelay = Math.min(this.#restartDelay * 2, 30_000);
			this.#restartTimer = setTimeout(() => {
				this.#restartTimer = null;
				this.ensureReady().catch(() => {});
			}, wait);
		}
	}

	#onData(proc, chunk) {
		if (proc !== this.#proc) return;
		this.#buffer += chunk;
		let newline = this.#buffer.indexOf("\n");
		while (newline !== -1) {
			const line = this.#buffer.slice(0, newline).trim();
			this.#buffer = this.#buffer.slice(newline + 1);
			if (line) {
				let message = null;
				try {
					message = JSON.parse(line);
				} catch {
					console.warn("[omp-desktop] non-JSON line from omp acp:", line.slice(0, 200));
				}
				if (message) this.#onMessage(message);
			}
			newline = this.#buffer.indexOf("\n");
		}
	}

	#onMessage(message) {
		if (typeof message.method === "string") {
			if (message.id !== undefined && message.id !== null) {
				const id = message.id;
				Promise.resolve()
					.then(() => this.#handlers.onRequest(message.method, message.params ?? {}, id))
					.then(
						result => this.#send({ jsonrpc: "2.0", id, result: result ?? null }),
						err =>
							this.#send({
								jsonrpc: "2.0",
								id,
								error: {
									code: typeof err?.code === "number" ? err.code : -32603,
									message: errorMessage(err),
								},
							}),
					)
					.catch(() => {});
				return;
			}
			try {
				this.#handlers.onNotification(message.method, message.params ?? {});
			} catch (err) {
				console.error("[omp-desktop] notification handler failed:", err);
			}
			return;
		}
		const pending = this.#pending.get(message.id);
		if (!pending) return;
		this.#pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.error) {
			const err = new Error(message.error.message || "ACP request failed");
			err.code = message.error.code;
			err.data = message.error.data;
			pending.reject(err);
		} else {
			pending.resolve(message.result);
		}
	}

	#send(message) {
		const proc = this.#proc;
		if (!proc || !proc.stdin.writable) throw new Error("omp acp is not running");
		proc.stdin.write(`${JSON.stringify(message)}\n`);
	}

	#rawRequest(method, params, timeoutMs) {
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers();
		const pending = { resolve, reject, timer: null };
		if (timeoutMs > 0) {
			pending.timer = setTimeout(() => {
				if (this.#pending.delete(id)) {
					reject(Object.assign(new Error(`ACP request timed out: ${method}`), { code: -32001 }));
				}
			}, timeoutMs);
		}
		this.#pending.set(id, pending);
		try {
			this.#send({ jsonrpc: "2.0", id, method, params });
		} catch (err) {
			this.#pending.delete(id);
			clearTimeout(pending.timer);
			reject(err);
		}
		return promise;
	}

	async request(method, params, timeoutMs = 0) {
		await this.ensureReady();
		return this.#rawRequest(method, params, timeoutMs);
	}

	async notify(method, params) {
		await this.ensureReady();
		this.#send({ jsonrpc: "2.0", method, params });
	}

	stop() {
		this.#stopped = true;
		clearTimeout(this.#restartTimer);
		const proc = this.#proc;
		if (proc) {
			try {
				proc.stdin.end();
				proc.kill("SIGTERM");
			} catch {
				// already exited
			}
		}
	}
}

async function handleAgentRequest(method, params, id) {
	switch (method) {
		case "session/request_permission":
			return handlePermissionRequest(params, id);
		case "elicitation/create":
			return handleElicitation(params, id);
		case "fs/read_text_file": {
			const target = expandHome(String(params.path ?? ""));
			let text;
			try {
				text = await fsp.readFile(target, "utf8");
			} catch (err) {
				if (err?.code === "ENOENT") throw Object.assign(new Error(`File not found: ${target}`), { code: -32002 });
				throw err;
			}
			const line = typeof params.line === "number" ? params.line : null;
			const limit = typeof params.limit === "number" ? params.limit : null;
			if (line !== null || limit !== null) {
				const lines = text.split("\n");
				const start = Math.max(0, (line ?? 1) - 1);
				text = lines.slice(start, limit !== null ? start + limit : undefined).join("\n");
			}
			return { content: text };
		}
		case "fs/write_text_file": {
			const target = expandHome(String(params.path ?? ""));
			await fsp.mkdir(path.dirname(target), { recursive: true });
			await fsp.writeFile(target, String(params.content ?? ""), "utf8");
			broadcast("file-changed", { path: target });
			return {};
		}
		case "terminal/create":
			return terminals.createAcp(params);
		case "terminal/output":
			return terminals.output(String(params.terminalId));
		case "terminal/wait_for_exit":
			return terminals.waitForExit(String(params.terminalId));
		case "terminal/kill":
			terminals.kill(String(params.terminalId));
			return {};
		case "terminal/release":
			return terminals.release(String(params.terminalId));
		default:
			throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
	}
}

function handleAgentNotification(method, params) {
	switch (method) {
		case "_omp/queue/completed": {
			completeQueuedTransfer(store.data.backgroundSessions, runtimes, params, endTurn);
			return;
		}
		case "session/update":
			handleSessionUpdate(params);
			return;
		case "$/cancel_request": {
			const key = String(params?.requestId ?? params?.id ?? "");
			if (!resolvePermission(key, "cancelled")) resolveElicitation(key, "cancel");
			return;
		}
		default:
			broadcast("acp-notification", { method, params });
	}
}

const acp = new OmpAcpClient({
	onRequest: handleAgentRequest,
	onNotification: handleAgentNotification,
	onStatusChange: () => scheduleBootstrapEmit(),
	onExit: () => {
		for (const [key] of Array.from(pendingPermissions.entries())) resolvePermission(key, "cancelled");
		for (const [key] of Array.from(pendingElicitations.entries())) resolveElicitation(key, "cancel");
		for (const rt of runtimes.values()) {
			rt.acpLoaded = false;
			if (rt.activeTurns > 0) {
				rt.activeTurns = 0;
				finalizeAllStreaming(rt);
				setSessionStatus(rt, "error", { error: acp.lastError });
			}
		}
	},
});

// ─── Bootstrap state ──────────────────────────────────────────────────────────

let bootstrapTimer = null;
let lastBootstrap = null;

function readDefaultModelFromConfig() {
	try {
		const text = fs.readFileSync(OMP_CONFIG_FILE, "utf8");
		const match = /^modelRoles:\s*\n(?:[ \t]+.*\n)*?[ \t]+default:\s*["']?([^"'\n#]+)/m.exec(text);
		return match ? match[1].trim() : "";
	} catch {
		return "";
	}
}

const FALLBACK_THINKING = [
	{ value: "off", name: "Off" },
	{ value: "auto", name: "Auto" },
	{ value: "minimal", name: "Minimal" },
	{ value: "low", name: "Low" },
	{ value: "medium", name: "Medium" },
	{ value: "high", name: "High" },
	{ value: "xhigh", name: "XHigh" },
];

/** Recipients with reply ceilings from the user's coordinator profile (agent dir); none without one. */
async function readCoordinatorRecipients() {
	try {
		const profile = JSON.parse(await fsp.readFile(path.join(OMP_AGENT_DIR, "coordinator-profile.json"), "utf8"));
		const recipients = Array.isArray(profile?.recipients) ? profile.recipients : [];
		return recipients
			.filter(r => r && typeof r.key === "string" && r.key.trim() && typeof r.maxChars === "number" && r.maxChars > 0)
			.map(r => ({ key: r.key.trim().toLowerCase(), maxChars: Math.floor(r.maxChars) }));
	} catch {
		return undefined;
	}
}

/** Facts about this machine and user, detected at runtime; nothing personal is compiled into the bundle. */
async function describeHost(st) {
	const cpus = os.cpus();
	const models = [...new Set(cpus.map(c => c.model.trim()).filter(m => m && m.toLowerCase() !== "unknown"))];
	let knowledgeVaultDir = typeof st.knowledgeVaultDir === "string" ? expandHome(st.knowledgeVaultDir) : "";
	if (!knowledgeVaultDir) {
		const documents = path.join(HOME, "Documents");
		const knowledge = path.join(documents, "Knowledge");
		knowledgeVaultDir = (await pathExists(knowledge)) ? knowledge : documents;
	}
	return {
		userName: os.userInfo().username,
		hostName: os.hostname(),
		agentDir: OMP_AGENT_DIR,
		knowledgeVaultDir,
		cpuModel: models.join(" + "),
		cpuCount: cpus.length,
		arch: process.arch,
		coordinatorRecipients: await readCoordinatorRecipients(),
	};
}

async function buildBootstrap() {
	await ready;
	await sessionIndex.ensureInitialScan();
	const st = store.data;
	const activeRt = st.activeSessionId ? runtimes.get(st.activeSessionId) : undefined;
	const options = activeRt?.configOptions?.length ? activeRt.configOptions : lastGlobalConfigOptions;
	const modelOption = findConfigOption(options, "model");
	const thinkingOption = findConfigOption(options, "thinking");
	const configuredModel = st.defaultModelId || readDefaultModelFromConfig();
	const models =
		modelOption?.type === "select"
			? modelOption.options.map(o => ({ value: o.value, name: o.name, description: o.description ?? undefined }))
			: configuredModel
				? [{ value: configuredModel, name: configuredModel }]
				: [];
	const thinkingOptions =
		thinkingOption?.type === "select"
			? thinkingOption.options.map(o => ({ value: o.value, name: o.name, description: o.description ?? undefined }))
			: FALLBACK_THINKING;
	const modes = activeRt?.modes ?? lastGlobalModes;
	const bootstrap = {
		connected: acp.connected,
		acpPid: acp.pid,
		activeSessionId: st.activeSessionId,
		activeCwd: activeRt?.cwd || st.activeCwd || HOME,
		...bootstrapModes(activeRt ?? { modes, configOptions: options }),
		currentModelId: modelOption?.currentValue ?? configuredModel,
		currentThinkingId: thinkingOption?.currentValue ?? (st.defaultThinkingId || "auto"),
		approvalMode: st.approvalMode,
		serviceTier: st.serviceTier,
		multitaskEnterWhileBusy: st.multitaskEnterWhileBusy,
		// Negotiated per connection; an agent that is not connected has advertised nothing.
		capabilities: ompCapabilities(acp.connected ? acp.initializeResult : null),
		models,
		thinkingOptions,
		availableCommands: (activeRt?.availableCommands?.length ? activeRt.availableCommands : lastGlobalCommands).map(
			c => ({ name: c.name, description: c.description ?? "", input: c.input ?? undefined }),
		),
		projects: buildProjects(),
		recentSessions: buildRecentSessions(),
		pinnedSessionIds: st.pinnedSessionIds,
		pages: st.pages,
		relays: relayCache.value,
		theme: st.ui.theme,
		sidebarCollapsed: st.ui.sidebarCollapsed,
		sidebarWidth: st.ui.sidebarWidth,
		rightPanelWidth: st.ui.rightPanelWidth,
		layoutMode: st.ui.layoutMode,
		paneMode: st.ui.paneMode,
		host: await describeHost(st),
	};
	lastBootstrap = bootstrap;
	return bootstrap;
}

function scheduleBootstrapEmit() {
	if (bootstrapTimer) return;
	bootstrapTimer = setTimeout(() => {
		bootstrapTimer = null;
		buildBootstrap()
			.then(bootstrap => broadcast("bootstrap-update", bootstrap))
			.catch(err => console.error("[omp-desktop] bootstrap build failed:", err));
	}, 120);
}

// ─── Relays (Chrome profiles behind omp browser-relay) ───────────────────────

const relayCache = { value: [], refreshedAt: 0, refreshing: null };

function probePort(port, timeoutMs = 250) {
	const { promise, resolve } = Promise.withResolvers();
	const socket = net.connect({ host: "127.0.0.1", port });
	const done = alive => {
		socket.destroy();
		resolve(alive);
	};
	socket.setTimeout(timeoutMs, () => done(false));
	socket.once("connect", () => done(true));
	socket.once("error", () => done(false));
	return promise;
}

async function listRelays() {
	let text = "";
	try {
		text = await fsp.readFile(RELAY_TSV, "utf8");
	} catch {
		return [];
	}
	const profiles = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const port = Number.parseInt(parts[2].trim(), 10);
		if (!Number.isFinite(port)) continue;
		profiles.push({ email: parts[0].trim(), profileDir: parts[1].trim(), port });
	}
	const alive = await Promise.all(profiles.map(p => probePort(p.port)));
	const relays = profiles.map((p, i) => ({ ...p, active: alive[i] }));
	relayCache.value = relays;
	relayCache.refreshedAt = Date.now();
	return relays;
}

function refreshRelaysIfStale() {
	if (Date.now() - relayCache.refreshedAt < 30_000 || relayCache.refreshing) return;
	relayCache.refreshing = listRelays()
		.catch(() => [])
		.finally(() => {
			relayCache.refreshing = null;
		});
}

async function wakeRelayProfile(emailOrPort) {
	const query = String(emailOrPort ?? "").trim();
	if (!query) return { ok: false, output: "No profile given" };
	if (await pathExists(OMP_CHROME_PROFILE_BIN)) {
		const res = await run(OMP_CHROME_PROFILE_BIN, ["wake", query], { timeout: 60_000 });
		await listRelays().catch(() => []);
		scheduleBootstrapEmit();
		return { ok: res.code === 0, output: `${res.stdout}${res.stderr}`.trim() };
	}
	const relays = relayCache.value.length ? relayCache.value : await listRelays();
	const profile = relays.find(r => r.email === query || String(r.port) === query || r.profileDir === query);
	if (!profile) return { ok: false, output: `Unknown relay profile: ${query}` };
	const chrome = ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find(p =>
		fs.existsSync(p),
	);
	if (!chrome) return { ok: false, output: "Google Chrome is not installed" };
	const child = spawn(chrome, [`--profile-directory=${profile.profileDir}`], { detached: true, stdio: "ignore" });
	child.unref();
	return { ok: true, output: `Launched ${chrome} --profile-directory=${profile.profileDir}` };
}

// ─── Git (local, authoritative) ───────────────────────────────────────────────

function gitRun(cwd, args, options = {}) {
	return run("git", ["-C", cwd, ...args], { timeout: options.timeout ?? 60_000, input: options.input });
}

const PORCELAIN_STATUS = {
	M: "modified",
	T: "modified",
	A: "added",
	C: "added",
	D: "deleted",
	R: "renamed",
	U: "conflicted",
};

function emptyGitStatus() {
	return {
		branch: "",
		head: "",
		isDirty: false,
		ahead: 0,
		behind: 0,
		stagedCount: 0,
		unstagedCount: 0,
		untrackedCount: 0,
		files: [],
		worktrees: [],
	};
}

function parseNumstat(out) {
	const map = new Map();
	const tokens = out.split("\0");
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (!token) {
			i++;
			continue;
		}
		const parts = token.split("\t");
		let filePath;
		if (parts.length >= 3 && parts[2] !== "") {
			filePath = parts[2];
			i += 1;
		} else {
			filePath = tokens[i + 2] ?? "";
			i += 3;
		}
		map.set(filePath, {
			added: parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0,
			deleted: parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0,
		});
	}
	return map;
}

function parseWorktrees(out) {
	const worktrees = [];
	let current = null;
	for (const line of out.split("\n")) {
		if (line.startsWith("worktree ")) {
			if (current) worktrees.push(current);
			current = { path: line.slice(9), branch: "", head: "" };
		} else if (current && line.startsWith("HEAD ")) {
			current.head = line.slice(5);
		} else if (current && line.startsWith("branch ")) {
			current.branch = line.slice(7).replace(/^refs\/heads\//, "");
		} else if (current && line === "detached") {
			current.branch = "(detached)";
		}
	}
	if (current) worktrees.push(current);
	worktrees.forEach((w, index) => {
		w.isMain = index === 0;
	});
	return worktrees;
}

async function gitStatus(cwdInput) {
	const cwd = path.resolve(expandHome(cwdInput || store.data.activeCwd || HOME));
	const res = await gitRun(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
	if (res.code !== 0) return emptyGitStatus();
	const status = emptyGitStatus();
	const tokens = res.stdout.split("\0");
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i];
		if (!entry) continue;
		if (entry.startsWith("# branch.oid ")) {
			status.head = entry.slice(13);
		} else if (entry.startsWith("# branch.head ")) {
			status.branch = entry.slice(14);
		} else if (entry.startsWith("# branch.ab ")) {
			const match = /\+(\d+) -(\d+)/.exec(entry);
			if (match) {
				status.ahead = Number(match[1]);
				status.behind = Number(match[2]);
			}
		} else if (entry.startsWith("1 ") || entry.startsWith("2 ") || entry.startsWith("u ")) {
			const kind = entry[0];
			const xy = entry.slice(2, 4);
			const fieldCount = kind === "1" ? 8 : kind === "2" ? 9 : 10;
			const fields = entry.split(" ");
			const filePath = fields.slice(fieldCount).join(" ");
			if (kind === "2") i += 1; // original path token follows a rename entry
			if (kind === "u") {
				status.files.push({ path: filePath, status: "conflicted", staged: false });
				status.unstagedCount += 1;
				continue;
			}
			const [x, y] = xy;
			if (x !== ".") {
				status.files.push({ path: filePath, status: PORCELAIN_STATUS[x] ?? "modified", staged: true });
				status.stagedCount += 1;
			}
			if (y !== ".") {
				status.files.push({ path: filePath, status: PORCELAIN_STATUS[y] ?? "modified", staged: false });
				status.unstagedCount += 1;
			}
		} else if (entry.startsWith("? ")) {
			status.files.push({ path: entry.slice(2), status: "untracked", staged: false });
			status.untrackedCount += 1;
		}
	}
	const [unstagedStat, stagedStat, worktreeRes] = await Promise.all([
		gitRun(cwd, ["diff", "--numstat", "-z"]),
		gitRun(cwd, ["diff", "--cached", "--numstat", "-z"]),
		gitRun(cwd, ["worktree", "list", "--porcelain"]),
	]);
	const unstagedMap = parseNumstat(unstagedStat.stdout);
	const stagedMap = parseNumstat(stagedStat.stdout);
	for (const file of status.files) {
		const stat = (file.staged ? stagedMap : unstagedMap).get(file.path);
		if (stat) {
			file.added = stat.added;
			file.deleted = stat.deleted;
		}
	}
	status.isDirty = status.files.length > 0;
	status.worktrees = worktreeRes.code === 0 ? parseWorktrees(worktreeRes.stdout) : [];
	if (status.branch === "(detached)") status.branch = status.head.slice(0, 10);
	return status;
}

async function readTextIfReasonable(file) {
	try {
		const st = await fsp.stat(file);
		if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
		const buf = await fsp.readFile(file);
		if (buf.subarray(0, 8192).includes(0)) return null;
		return buf.toString("utf8");
	} catch {
		return null;
	}
}

async function gitShow(cwd, spec) {
	const res = await gitRun(cwd, ["show", spec]);
	if (res.code !== 0) return "";
	return res.stdout.includes("\0") ? "" : res.stdout;
}

async function gitDiff(params = {}) {
	const cwd = path.resolve(expandHome(params.cwd || store.data.activeCwd || HOME));
	const cached = Boolean(params.cached);
	const filterPath = typeof params.path === "string" && params.path ? params.path : undefined;
	const diffArgs = ["diff", "--no-color", "--no-ext-diff"];
	if (cached) diffArgs.push("--cached");
	if (filterPath) diffArgs.push("--", filterPath);
	const [diffRes, status] = await Promise.all([gitRun(cwd, diffArgs), gitStatus(cwd)]);
	let rawDiff = diffRes.code === 0 ? diffRes.stdout : "";
	const selected = status.files
		.filter(f => (cached ? f.staged : !f.staged))
		.filter(f => !filterPath || f.path === filterPath)
		.slice(0, 300);
	if (!cached) {
		const untracked = selected.filter(f => f.status === "untracked").slice(0, 50);
		for (const file of untracked) {
			const res = await gitRun(cwd, ["diff", "--no-color", "--no-index", "--", "/dev/null", file.path]);
			if (res.stdout) rawDiff += res.stdout;
		}
	}
	const files = [];
	await mapLimit(selected, 8, async file => {
		let oldText = "";
		let newText = "";
		if (file.status !== "added" && file.status !== "untracked") {
			oldText = await gitShow(cwd, cached ? `HEAD:${file.path}` : `:${file.path}`);
			if (!oldText && !cached) oldText = await gitShow(cwd, `HEAD:${file.path}`);
		}
		if (file.status !== "deleted") {
			newText = cached
				? await gitShow(cwd, `:${file.path}`)
				: ((await readTextIfReasonable(path.join(cwd, file.path))) ?? "");
		}
		let added = file.added ?? 0;
		let deleted = file.deleted ?? 0;
		if (file.status === "untracked") {
			added = newText ? newText.split("\n").length - (newText.endsWith("\n") ? 1 : 0) : 0;
			deleted = 0;
		}
		files.push({ path: file.path, oldText, newText, added, deleted, status: file.status });
	});
	files.sort((a, b) => a.path.localeCompare(b.path));
	return { rawDiff, files, numstat: files.map(f => ({ path: f.path, added: f.added, deleted: f.deleted })) };
}

async function gitStage(params = {}) {
	const cwd = path.resolve(expandHome(params.cwd || store.data.activeCwd || HOME));
	const paths = (Array.isArray(params.paths) ? params.paths : []).map(String).filter(Boolean);
	const action = params.action ?? "stage";
	if (paths.length > 0) {
		if (action === "stage") {
			await gitRun(cwd, ["add", "-A", "--", ...paths]);
		} else if (action === "unstage") {
			const res = await gitRun(cwd, ["restore", "--staged", "--", ...paths]);
			if (res.code !== 0) await gitRun(cwd, ["reset", "-q", "--", ...paths]);
		} else if (action === "discard") {
			const before = await gitStatus(cwd);
			const untracked = new Set(before.files.filter(f => f.status === "untracked").map(f => f.path));
			const tracked = paths.filter(p => !untracked.has(p));
			const fresh = paths.filter(p => untracked.has(p));
			if (tracked.length > 0) await gitRun(cwd, ["restore", "--worktree", "--", ...tracked]);
			if (fresh.length > 0) await gitRun(cwd, ["clean", "-f", "--", ...fresh]);
		}
	}
	return gitStatus(cwd);
}

async function gitCommit(params = {}) {
	const cwd = path.resolve(expandHome(params.cwd || store.data.activeCwd || HOME));
	const message = String(params.message ?? "").trim();
	if (!message) return { success: false, output: "Commit message is empty" };
	const before = await gitStatus(cwd);
	const outputs = [];
	if (before.stagedCount === 0) {
		const add = await gitRun(cwd, ["add", "-A"]);
		outputs.push(add.stdout, add.stderr);
	}
	const commit = await gitRun(cwd, ["commit", "-m", message], { timeout: 300_000 });
	outputs.push(commit.stdout, commit.stderr);
	if (commit.code !== 0) return { success: false, output: outputs.join("").trim() };
	const sha = (await gitRun(cwd, ["rev-parse", "HEAD"])).stdout.trim();
	if (params.push) {
		let push = await gitRun(cwd, ["push"], { timeout: 300_000 });
		if (push.code !== 0 && /no upstream/i.test(push.stderr)) {
			push = await gitRun(cwd, ["push", "-u", "origin", "HEAD"], { timeout: 300_000 });
		}
		outputs.push(push.stdout, push.stderr);
		if (push.code !== 0) return { success: false, sha, output: outputs.join("").trim() };
	}
	return { success: true, sha, output: outputs.join("").trim() };
}

async function gitBranches(params = {}) {
	const cwd = path.resolve(expandHome(params.cwd || store.data.activeCwd || HOME));
	const action = params.action ?? "list";
	const branch = typeof params.branch === "string" ? params.branch.trim() : "";
	let error;
	if (action === "checkout" && branch) {
		const res = await gitRun(cwd, ["switch", branch]);
		if (res.code !== 0) {
			const fallback = await gitRun(cwd, ["checkout", branch]);
			if (fallback.code !== 0) error = fallback.stderr.trim() || res.stderr.trim();
		}
	} else if (action === "create" && branch) {
		const res = await gitRun(cwd, ["switch", "-c", branch]);
		if (res.code !== 0) error = res.stderr.trim();
	}
	const [current, list] = await Promise.all([
		gitRun(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
		gitRun(cwd, ["branch", "--format=%(refname:short)", "--sort=-committerdate"]),
	]);
	return {
		current: current.code === 0 ? current.stdout.trim() : "",
		branches:
			list.code === 0
				? list.stdout
						.split("\n")
						.map(b => b.trim())
						.filter(Boolean)
				: [],
		...(error ? { error } : {}),
	};
}

async function gitWorktrees(params = {}) {
	const cwd = path.resolve(expandHome(params.cwd || store.data.activeCwd || HOME));
	const action = params.action ?? "list";
	let error;
	if (action === "create") {
		const branch =
			typeof params.branch === "string" && params.branch.trim() ? params.branch.trim() : `omp/${Date.now()}`;
		const top = (await gitRun(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim() || cwd;
		const target =
			typeof params.worktreePath === "string" && params.worktreePath
				? path.resolve(expandHome(params.worktreePath))
				: path.join(HOME, ".omp", "worktrees", `${path.basename(top)}-${branch.replace(/[^\w.-]+/g, "-")}`);
		await fsp.mkdir(path.dirname(target), { recursive: true });
		const exists = (await gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
		const res = exists
			? await gitRun(cwd, ["worktree", "add", target, branch], { timeout: 300_000 })
			: await gitRun(cwd, ["worktree", "add", "-b", branch, target], { timeout: 300_000 });
		if (res.code !== 0) error = res.stderr.trim();
	} else if (action === "remove" && typeof params.worktreePath === "string" && params.worktreePath) {
		const res = await gitRun(cwd, ["worktree", "remove", path.resolve(expandHome(params.worktreePath))]);
		if (res.code !== 0) error = res.stderr.trim();
	}
	const list = await gitRun(cwd, ["worktree", "list", "--porcelain"]);
	return { worktrees: list.code === 0 ? parseWorktrees(list.stdout) : [], ...(error ? { error } : {}) };
}

// ─── Local session file operations ────────────────────────────────────────────

function sessionArtifactDir(file) {
	return file.endsWith(".jsonl") ? file.slice(0, -6) : `${file}.artifacts`;
}

async function parseSessionFileTimeline(file) {
	const timeline = [];
	const toolItems = new Map();
	if (!file || !(await pathExists(file))) return timeline;
	const rl = readline.createInterface({
		input: fs.createReadStream(file, { encoding: "utf8" }),
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	for await (const line of rl) {
		if (!line.startsWith('{"type":"message"')) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry.message;
		if (!isObject(message)) continue;
		const timestamp =
			typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp) || Date.now();
		if (message.role === "user") {
			const text = extractUserText(message);
			if (!text) continue;
			timeline.push({ kind: "user", id: `user-${entry.id}`, text, timestamp });
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			let assistant = null;
			for (const block of message.content) {
				if (!isObject(block)) continue;
				if (block.type === "thinking" || block.type === "text") {
					if (!assistant) {
						assistant = {
							kind: "assistant",
							id: `assistant-${entry.id}-${timeline.length}`,
							text: "",
							thoughtText: "",
							isThinking: false,
							isStreaming: false,
							model: typeof message.model === "string" ? message.model : undefined,
							timestamp,
						};
						timeline.push(assistant);
					}
					if (block.type === "thinking") assistant.thoughtText += String(block.thinking ?? "");
					else assistant.text += String(block.text ?? "");
				} else if (block.type === "toolCall") {
					assistant = null;
					const args = isObject(block.arguments) ? block.arguments : undefined;
					const item = {
						kind: "tool_call",
						id: `tool-${block.id}`,
						toolCallId: String(block.id),
						title: typeof args?.i === "string" ? args.i : String(block.name ?? "Tool call"),
						name: String(block.name ?? ""),
						toolKind: normalizeToolKind(undefined, block.name),
						status: "completed",
						rawInput: args,
						outputText: "",
						diffs: [],
						startedAt: timestamp,
						completedAt: timestamp,
					};
					toolItems.set(item.toolCallId, item);
					timeline.push(item);
				}
			}
		} else if (message.role === "toolResult") {
			const item = toolItems.get(String(message.toolCallId));
			if (item) {
				const text = extractUserText(message);
				item.outputText = text.length > 20_000 ? `${text.slice(0, 20_000)}\n…` : text;
				if (message.isError) item.status = "failed";
			}
		}
	}
	return timeline;
}

async function parseCodexRolloutTimeline(sessionId) {
	const timeline = [];
	if (!fs.existsSync(CODEX_STATE_DB)) return timeline;
	let rolloutPath = "";
	let fallbackUserText = "";
	let fallbackPreview = "";
	let db = null;
	try {
		db = new DatabaseSync(CODEX_STATE_DB, { readOnly: true });
		const row = db
			.prepare("SELECT rollout_path, title, first_user_message, preview, updated_at_ms FROM threads WHERE id = ?")
			.get(String(sessionId));
		if (row) {
			rolloutPath = typeof row.rollout_path === "string" ? row.rollout_path : "";
			fallbackUserText = String(row.first_user_message || row.title || "").trim();
			fallbackPreview = String(row.preview || "").trim();
		}
	} catch {
	} finally {
		try {
			db?.close();
		} catch {}
	}
	if (rolloutPath && (await pathExists(rolloutPath))) {
		const toolItems = new Map();
		const rl = readline.createInterface({
			input: fs.createReadStream(rolloutPath, { encoding: "utf8" }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		let idx = 0;
		for await (const line of rl) {
			if (!line) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			idx += 1;
			const ts = Date.parse(entry.timestamp) || Date.now();
			const p = entry.payload;
			if (entry.type === "response_item" && isObject(p)) {
				if (p.type === "message" && p.role === "user" && Array.isArray(p.content)) {
					const text = p.content
						.filter(
							c => isObject(c) && (c.type === "input_text" || c.type === "text") && typeof c.text === "string",
						)
						.map(c => c.text)
						.join("\n")
						.trim();
					if (text) timeline.push({ kind: "user", id: `codex-u-${idx}`, text, timestamp: ts });
				} else if (p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
					const text = p.content
						.filter(
							c => isObject(c) && (c.type === "output_text" || c.type === "text") && typeof c.text === "string",
						)
						.map(c => c.text)
						.join("\n")
						.trim();
					if (text) {
						timeline.push({
							kind: "assistant",
							id: `codex-a-${idx}`,
							text,
							thoughtText: "",
							isThinking: false,
							isStreaming: false,
							timestamp: ts,
						});
					}
				} else if (p.type === "function_call" || p.type === "custom_tool_call") {
					const callId = String(p.call_id || p.id || `call-${idx}`);
					const name = String(p.name || "tool");
					const item = {
						kind: "tool_call",
						id: `codex-tc-${callId}`,
						toolCallId: callId,
						title: `Ran ${name}`,
						name,
						toolKind: normalizeToolKind(undefined, name),
						status: "completed",
						outputText: "",
						diffs: [],
						startedAt: ts,
						completedAt: ts,
					};
					toolItems.set(callId, item);
					timeline.push(item);
				} else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
					const callId = String(p.call_id || "");
					const item = toolItems.get(callId);
					if (item) {
						const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
						item.outputText = out.length > 16_000 ? `${out.slice(0, 16_000)}\n…` : out;
					}
				}
			}
		}
	}
	if (timeline.length === 0 && (fallbackUserText || fallbackPreview)) {
		if (fallbackUserText)
			timeline.push({ kind: "user", id: `codex-u-fallback`, text: fallbackUserText, timestamp: Date.now() });
		if (fallbackPreview && fallbackPreview !== fallbackUserText) {
			timeline.push({
				kind: "assistant",
				id: `codex-a-fallback`,
				text: fallbackPreview,
				thoughtText: "",
				isThinking: false,
				isStreaming: false,
				timestamp: Date.now(),
			});
		}
	}
	return timeline;
}

async function renameSessionLocal(sessionId, title) {
	return renameSessionLocalWithIndex(sessionId, title, { sessionIndex, fsp });
}

async function forkSessionLocal(sessionId) {
	const entry = await sessionIndex.resolve(sessionId);
	if (!entry?.file) throw new Error(`Session file not found for ${sessionId}`);
	const newId = uuidv7();
	const content = await fsp.readFile(entry.file, "utf8");
	const lines = content.split("\n");
	const title = `Fork: ${store.data.sessionTitles[sessionId] || entry.title || "session"}`;
	for (let i = 0; i < Math.min(lines.length, 5); i++) {
		if (lines[i].startsWith('{"type":"session"')) {
			const parsed = JSON.parse(lines[i]);
			parsed.id = newId;
			parsed.timestamp = new Date().toISOString();
			lines[i] = JSON.stringify(parsed);
		} else if (lines[i].startsWith('{"type":"title"')) {
			lines[i] = JSON.stringify({
				type: "title",
				v: 1,
				title,
				source: "user",
				updatedAt: new Date().toISOString(),
				pad: " ".repeat(64),
			});
		}
	}
	const stamp = new Date().toISOString().replace(/:/g, "-").replace(".", "-");
	const target = path.join(path.dirname(entry.file), `${stamp}_${newId}.jsonl`);
	await fsp.writeFile(target, lines.join("\n"), "utf8");
	sessionIndex.upsertLive({ sessionId: newId, cwd: entry.cwd, title });
	const fresh = sessionIndex.get(newId);
	if (fresh) {
		fresh.file = target;
		fresh.bucket = entry.bucket;
	}
	return newId;
}

async function deleteSessionLocal(sessionId) {
	const entry = await sessionIndex.resolve(sessionId);
	if (!entry?.file) return false;
	await fsp.rm(entry.file, { force: true });
	await fsp.rm(sessionArtifactDir(entry.file), { recursive: true, force: true });
	return true;
}

async function searchSessionsLocal(query, cwd, limit = 50) {
	const q = String(query ?? "").trim();
	if (!q) return [];
	await sessionIndex.ensureInitialScan();
	const lower = q.toLowerCase();
	const results = [];
	const seen = new Set();
	const scope = typeof cwd === "string" && cwd ? path.resolve(expandHome(cwd)) : "";
	for (const entry of sessionIndex.list()) {
		if (results.length >= limit) break;
		if (scope && entry.cwd && !sessionMatchesRoots(entry.cwd, [scope])) continue;
		const title = store.data.sessionTitles[entry.sessionId] || entry.title || "";
		if (title.toLowerCase().includes(lower)) {
			seen.add(entry.sessionId);
			results.push({
				sessionId: entry.sessionId,
				cwd: entry.cwd,
				title,
				snippet: title,
				updatedAt: entry.updatedAt,
			});
		}
	}
	if (results.length < limit) {
		const res = await run(
			"rg",
			[
				"-i",
				"-F",
				"-m",
				"1",
				"--max-columns",
				"600",
				"--max-columns-preview",
				"-g",
				"*.jsonl",
				"-g",
				"!**/.*",
				"-n",
				q,
				SESSIONS_DIR,
			],
			{ timeout: 15_000, maxBuffer: 64 * 1024 * 1024 },
		);
		for (const line of res.stdout.split("\n")) {
			if (results.length >= limit) break;
			const match = /^(.*?\.jsonl):(\d+):(.*)$/.exec(line);
			if (!match) continue;
			const parsed = parseSessionFileName(path.basename(match[1]));
			if (!parsed || seen.has(parsed.sessionId)) continue;
			// Only top-level session transcripts (<sessions>/<bucket>/<file>.jsonl), not subagent transcripts.
			if (path.dirname(path.dirname(match[1])) !== SESSIONS_DIR) continue;
			const entry = sessionIndex.get(parsed.sessionId);
			if (entry) await sessionIndex.loadHeader(entry, 16384);
			if (scope && entry?.cwd && !sessionMatchesRoots(entry.cwd, [scope])) continue;
			seen.add(parsed.sessionId);
			const textLine = match[3];
			const idx = textLine.toLowerCase().indexOf(lower);
			const snippet =
				idx >= 0 ? textLine.slice(Math.max(0, idx - 80), idx + q.length + 120) : textLine.slice(0, 200);
			results.push({
				sessionId: parsed.sessionId,
				cwd: entry?.cwd ?? "",
				title: store.data.sessionTitles[parsed.sessionId] || entry?.title || "Untitled session",
				snippet: snippet.replace(/\\n/g, " ").replace(/\s+/g, " ").trim(),
				updatedAt: entry?.updatedAt ?? parsed.createdAt,
			});
		}
	}
	return results;
}

// ─── Local _omp/* extension fallbacks ─────────────────────────────────────────

function parseFrontmatter(text) {
	const out = {};
	if (!text.startsWith("---")) return out;
	const end = text.indexOf("\n---", 3);
	if (end === -1) return out;
	for (const line of text.slice(3, end).split("\n")) {
		const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (match) out[match[1]] = match[2].replace(/^["']|["']$/g, "").trim();
	}
	return out;
}

async function listSkillsLocal(cwd) {
	const sources = [
		{ dir: path.join(OMP_AGENT_DIR, "skills"), source: "user" },
		{ dir: path.join(OMP_AGENT_DIR, "managed-skills"), source: "managed" },
	];
	if (cwd) sources.push({ dir: path.join(path.resolve(expandHome(cwd)), ".omp", "skills"), source: "project" });
	const skills = [];
	const seen = new Set();
	for (const { dir, source } of sources) {
		const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			const filePath = path.join(dir, entry.name, "SKILL.md");
			let text;
			try {
				text = await fsp.readFile(filePath, "utf8");
			} catch {
				continue;
			}
			const fm = parseFrontmatter(text);
			const name = fm.name || entry.name;
			if (seen.has(name)) continue;
			seen.add(name);
			skills.push({ name, description: fm.description || "", source, filePath, enabled: fm.disabled !== "true" });
		}
	}
	skills.sort((a, b) => a.name.localeCompare(b.name));
	return skills;
}

async function resolveSkillFile(params) {
	if (typeof params.filePath === "string" && params.filePath) return path.resolve(expandHome(params.filePath));
	const name = String(params.name ?? "");
	const skills = await listSkillsLocal(typeof params.cwd === "string" ? params.cwd : undefined);
	const found = skills.find(s => s.name === name);
	return found ? found.filePath : path.join(OMP_AGENT_DIR, "skills", name, "SKILL.md");
}

function agentsMdPaths(cwd) {
	const global = path.join(OMP_AGENT_DIR, "AGENTS.md");
	const root = path.resolve(expandHome(cwd || store.data.activeCwd || HOME));
	const candidates = [path.join(root, "AGENTS.md"), path.join(root, ".omp", "AGENTS.md")];
	const project = candidates.find(p => fs.existsSync(p)) ?? candidates[0];
	return { global, project };
}

const listFilesLocal = createFileLister({
	spawn,
	getDefaultCwd: () => store.data?.activeCwd || HOME,
	homeDir: HOME,
});

async function querySubagentsLocal(params) {
	const sessionId = String(params.sessionId ?? store.data.activeSessionId ?? "");
	const entry = sessionId ? await sessionIndex.resolve(sessionId) : null;
	if (!entry?.file) return { subagents: [] };
	const dir = sessionArtifactDir(entry.file);
	const subagents = [];
	const visit = async (folder, parentId) => {
		const entries = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []);
		for (const item of entries) {
			const full = path.join(folder, item.name);
			if (item.isFile() && item.name.endsWith(".jsonl")) {
				const st = await fsp.stat(full).catch(() => null);
				if (!st) continue;
				const id = item.name.slice(0, -6);
				subagents.push({
					id,
					displayName: id,
					kind: "sub",
					parentId,
					status: "unknown",
					createdAt: st.birthtimeMs || st.ctimeMs,
					lastActivity: st.mtimeMs,
					sessionFile: full,
				});
			} else if (item.isDirectory() && item.name === "subagents") {
				await visit(full, parentId);
			}
		}
	};
	await visit(dir, "main");
	subagents.sort((a, b) => a.createdAt - b.createdAt);
	return { subagents };
}

async function subagentTranscriptLocal(params) {
	let file = typeof params.sessionFile === "string" ? params.sessionFile : "";
	const id = String(params.subagentId ?? params.id ?? "");
	if (!file && id) {
		const { subagents } = await querySubagentsLocal(params);
		file = subagents.find(s => s.id === id)?.sessionFile ?? "";
	}
	if (!file) return { entries: [], transcript: "" };
	const timeline = await parseSessionFileTimeline(file);
	const entries = [];
	const parts = [];
	let size = 0;
	for (const item of timeline) {
		let role = item.kind;
		let text = "";
		if (item.kind === "user" || item.kind === "assistant") text = item.text;
		else if (item.kind === "tool_call") {
			role = `tool:${item.name}`;
			text = `${item.title}\n${item.outputText}`;
		}
		if (!text) continue;
		entries.push({ role, text, timestamp: item.timestamp ?? item.startedAt });
		if (size < 400_000) {
			parts.push(`## ${role}\n\n${text}\n`);
			size += text.length;
		}
	}
	return { entries, transcript: parts.join("\n") };
}

function jobsFromTerminals() {
	return terminals
		.list()
		.filter(tab => tab.isAcpOwned)
		.map(tab => {
			const term = terminals.get(tab.id);
			return {
				id: tab.id,
				command: tab.title,
				status: tab.isRunning ? "running" : tab.exitCode === 0 ? "completed" : "failed",
				startTime: term?.startedAt ?? Date.now(),
				elapsedMs: term ? (term.exitedAt || Date.now()) - term.startedAt : 0,
				output: tab.output.slice(-4000),
				pid: term?.proc.pid,
			};
		});
}

function systemdEscape(value) {
	return `"${String(value)
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n")
		.replace(/%/g, "%%")
		.replace(/\$/g, "$$$$")}"`;
}

function cronToOnCalendar(schedule) {
	const text = String(schedule ?? "").trim();
	const fields = text.split(/\s+/);
	if (fields.length !== 5 || !fields.every(f => /^[\d*,/-]+$/.test(f))) return text || "daily";
	const [minute, hour, dom, month, dow] = fields;
	const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const conv = f => (f === "*" ? "*" : f.replace(/\*\/(\d+)/g, "00/$1"));
	const dowPart =
		dow === "*"
			? ""
			: `${dow
					.split(",")
					.map(d =>
						d.includes("-")
							? d
									.split("-")
									.map(x => dowNames[Number(x) % 7])
									.join("..")
							: dowNames[Number(d) % 7],
					)
					.join(",")} `;
	return `${dowPart}*-${conv(month)}-${conv(dom)} ${conv(hour)}:${conv(minute)}:00`;
}

async function listAutomationsLocal() {
	const timers = await run("systemctl", ["--user", "list-timers", "--all", "--output=json"], { timeout: 10_000 });
	let parsed = [];
	try {
		parsed = JSON.parse(timers.stdout || "[]");
	} catch {
		parsed = [];
	}
	const ompTimers = (Array.isArray(parsed) ? parsed : []).filter(
		t => isObject(t) && typeof t.unit === "string" && t.unit.startsWith("omp-"),
	);
	const units = ompTimers.map(t => t.unit);
	const services = ompTimers.map(t => t.activates).filter(u => typeof u === "string");
	const showRes = units.length
		? await run(
				"systemctl",
				[
					"--user",
					"show",
					...units,
					...services,
					"-p",
					"Id,Description,TimersCalendar,UnitFileState,Result,ActiveState,WorkingDirectory",
				],
				{
					timeout: 10_000,
				},
			)
		: { stdout: "" };
	const props = new Map();
	for (const block of showRes.stdout.split("\n\n")) {
		const map = {};
		for (const line of block.split("\n")) {
			const eq = line.indexOf("=");
			if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1);
		}
		if (map.Id) props.set(map.Id, map);
	}
	const desktopByUnit = new Map(store.data.automations.map(a => [a.unitName ? `${a.unitName}.timer` : a.id, a]));
	const desktopById = new Map(store.data.automations.map(a => [a.id, a]));
	const automations = ompTimers.map(t => {
		const p = props.get(t.unit) ?? {};
		const svc = props.get(t.activates) ?? {};
		const own = desktopByUnit.get(t.unit) ?? desktopById.get(t.unit);
		const calendar = /OnCalendar=([^;}]+)/.exec(p.TimersCalendar ?? "")?.[1]?.trim();
		const lastMicros = typeof t.last === "number" && t.last > 0 ? t.last : null;
		return {
			id: own?.id ?? t.unit,
			name: own?.name ?? t.unit.replace(/\.timer$/, ""),
			description: own?.description ?? (p.Description || svc.Description || undefined),
			schedule: own?.schedule ?? calendar ?? "",
			cwd: own?.cwd ?? (svc.WorkingDirectory || HOME),
			model: own?.model ?? "",
			effort: own?.effort ?? "auto",
			prompt: own?.prompt ?? "",
			enabled:
				typeof own?.enabled === "boolean"
					? own.enabled
					: p.UnitFileState === "enabled" || p.UnitFileState === "enabled-runtime",
			lastRunAt: lastMicros ? new Date(lastMicros / 1000).toISOString() : undefined,
			lastStatus:
				svc.ActiveState === "activating"
					? "running"
					: svc.Result === "success"
						? "success"
						: svc.Result
							? "failed"
							: "idle",
			unitName: t.unit.replace(/\.timer$/, ""),
		};
	});
	for (const own of store.data.automations) {
		if (!automations.some(a => a.id === own.id)) automations.push({ ...own, lastStatus: own.lastStatus ?? "idle" });
	}
	if (fs.existsSync(CODEX_DEV_DB)) {
		let db = null;
		try {
			db = new DatabaseSync(CODEX_DEV_DB, { readOnly: true });
			const rows = db
				.prepare("SELECT id, name, prompt, status, rrule, model, reasoning_effort, last_run_at FROM automations")
				.all();
			for (const row of rows) {
				if (!row || typeof row.id !== "string") continue;
				if (automations.some(a => a.id === row.id)) continue;
				automations.push({
					id: row.id,
					name: String(row.name || row.id),
					schedule: String(row.rrule || "daily").replace(/^RRULE:/, ""),
					cwd: HOME,
					model: String(row.model || "google-antigravity/gemini-4-argon"),
					effort: String(row.reasoning_effort || "high"),
					prompt: String(row.prompt || ""),
					enabled: row.status === "ACTIVE",
					lastRunAt: typeof row.last_run_at === "number" ? new Date(row.last_run_at).toISOString() : undefined,
					lastStatus: "idle",
				});
			}
		} catch {
		} finally {
			try {
				db?.close();
			} catch {}
		}
	}
	const userTimerFiles = await fsp.readdir(SYSTEMD_USER_DIR).catch(() => []);
	for (const file of userTimerFiles) {
		if (!file.endsWith(".timer") || (!file.startsWith("omp-") && !file.startsWith("kb-"))) continue;
		const unitId = file.replace(/\.timer$/, "");
		if (automations.some(a => a.unitName === unitId || a.id === file)) continue;
		const timerText = await fsp.readFile(path.join(SYSTEMD_USER_DIR, file), "utf8").catch(() => "");
		const cal = /^\s*OnCalendar=(.+)$/m.exec(timerText)?.[1]?.trim() || "scheduled";
		const desc = /^\s*Description=(.+)$/m.exec(timerText)?.[1]?.trim() || unitId;
		automations.push({
			id: file,
			name: desc,
			schedule: cal,
			cwd: HOME,
			model: "google-antigravity/gemini-4-argon",
			effort: "high",
			prompt: `Systemd timer unit ${file}`,
			enabled: false,
			lastStatus: "idle",
			unitName: unitId,
		});
	}
	return { automations };
}

async function saveAutomationLocal(params) {
	const input = isObject(params.automation) ? params.automation : params;
	const id = typeof input.id === "string" && input.id ? input.id : `auto-${crypto.randomBytes(4).toString("hex")}`;
	const automation = {
		id,
		name: String(input.name ?? "Automation"),
		description: typeof input.description === "string" ? input.description : undefined,
		schedule: String(input.schedule ?? "daily"),
		cwd: path.resolve(expandHome(String(input.cwd || store.data.activeCwd || HOME))),
		model: String(input.model ?? ""),
		effort: String(input.effort ?? "auto"),
		prompt: String(input.prompt ?? ""),
		enabled: input.enabled !== false,
		lastStatus: "idle",
	};
	const list = store.data.automations.filter(a => a.id !== id);
	list.push(automation);
	store.update({ automations: list });
	return listAutomationsLocal();
}

async function toggleAutomationLocal(params) {
	return toggleAutomationInStore({ store, listAutomations: listAutomationsLocal, homeDir: HOME }, params);
}

async function deleteAutomationLocal(params) {
	const id = String(params.id ?? "");
	store.update({ automations: store.data.automations.filter(a => a.id !== id) });
	return listAutomationsLocal();
}

async function runAutomationLocal(params) {
	const id = String(params.id ?? "");
	const { automations } = await listAutomationsLocal();
	const target = automations.find(a => a.id === id) || (isObject(params.automation) ? params.automation : null);
	const cwd = resolveCwd(target?.cwd || params.cwd || store.data.activeCwd || HOME);
	const promptText = String(target?.prompt || params.prompt || `Run automation ${target?.name || id}`).trim();
	const created = await bridge.createSession(cwd);
	const sessionId = created.sessionId;
	if (target?.model) {
		await bridge.setConfigOption({ sessionId, configId: "model", value: String(target.model) }).catch(() => {});
	}
	if (target?.effort) {
		await bridge.setConfigOption({ sessionId, configId: "thinking", value: String(target.effort) }).catch(() => {});
	}
	await bridge.sendPrompt({ sessionId, text: promptText, mode: "background" });
	return { success: true, sessionId, cwd };
}

async function queryMemoryLocal(params) {
	const query = String(params.query ?? "").trim();
	if (!query) return { memories: [] };
	const limit = typeof params.limit === "number" ? params.limit : 20;
	const res = await run("kb", ["recall", query], { timeout: 30_000 });
	const blocks = res.stdout
		.split(/\n(?=- |\d+\. |#{1,3} )|\n\s*\n/)
		.map(b => b.trim())
		.filter(Boolean)
		.slice(0, limit);
	return {
		memories: blocks.map((content, index) => ({
			id: `kb-${index}-${crypto.createHash("sha1").update(content).digest("hex").slice(0, 8)}`,
			title: firstLine(content.replace(/^[-#\d.\s]+/, ""), 90),
			content,
			source: "kb",
			score: 1 - index / Math.max(1, blocks.length),
		})),
		...(res.code !== 0 ? { error: res.stderr.trim() } : {}),
	};
}

async function settingsGetLocal() {
	const res = await run(OMP_BIN, ["config", "list", "--json"], { timeout: 20_000 });
	let settings = {};
	try {
		settings = JSON.parse(res.stdout);
	} catch {
		settings = {};
	}
	return {
		settings,
		values: settings,
		path: OMP_CONFIG_FILE,
		desktop: { approvalMode: store.data.approvalMode, serviceTier: store.data.serviceTier, ui: store.data.ui },
	};
}

async function settingsSetLocal(params) {
	const key = String(params.key ?? "");
	if (!key) return { success: false, error: "key required" };
	if (key === "approvalMode" || key === "tools.approvalMode") {
		await bridge.setApprovalMode({ mode: params.value });
	}
	if (key === "serviceTier") {
		await bridge.setServiceTier({ serviceTier: params.value });
		return { success: true };
	}
	const value = typeof params.value === "string" ? params.value : JSON.stringify(params.value);
	const res = await run(OMP_BIN, ["config", "set", key, value], { timeout: 20_000 });
	return { success: res.code === 0, output: `${res.stdout}${res.stderr}`.trim() };
}

async function listPluginsLocal() {
	const plugins = [];
	for (const dir of [path.join(OMP_AGENT_DIR, "extensions"), path.join(OMP_AGENT_DIR, "plugins")]) {
		const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			let version = "";
			let description = "";
			const pkg = await readJsonFile(path.join(full, "package.json"), null);
			if (isObject(pkg)) {
				version = typeof pkg.version === "string" ? pkg.version : "";
				description = typeof pkg.description === "string" ? pkg.description : "";
			}
			const name = entry.name.replace(/\.(ts|js|mjs)$/, "");
			plugins.push({
				id: name,
				name,
				version,
				description,
				enabled: !entry.name.endsWith(".disabled"),
				source: full,
			});
		}
	}
	return { plugins, extensions: plugins };
}

const LOCAL_EXT = {
	"_omp/git/status": p => gitStatus(p.cwd),
	"_omp/git/diff": p => gitDiff(p),
	"_omp/git/stage": async p => ({ success: true, status: await gitStage(p) }),
	"_omp/git/commit": p => gitCommit(p),
	"_omp/git/branches": p => gitBranches(p),
	"_omp/git/worktrees": p => gitWorktrees(p),
	"_omp/skills/list": async p => ({ skills: await listSkillsLocal(p.cwd) }),
	"omp/skills": async p => ({ skills: await listSkillsLocal(p.cwd) }),
	"_omp/skills/get": async p => {
		const filePath = await resolveSkillFile(p);
		return {
			name: p.name ?? path.basename(path.dirname(filePath)),
			filePath,
			content: await fsp.readFile(filePath, "utf8").catch(() => ""),
		};
	},
	"_omp/skills/save": async p => {
		const filePath = await resolveSkillFile(p);
		await fsp.mkdir(path.dirname(filePath), { recursive: true });
		await fsp.writeFile(filePath, String(p.content ?? ""), "utf8");
		return { success: true, filePath };
	},
	"_omp/plugins/list": () => listPluginsLocal(),
	"_omp/plugins/manage": () => ({
		success: false,
		unsupported: true,
		error: "Plugin management needs omp with _omp/plugins/manage",
	}),
	"_omp/extensions": () => listPluginsLocal(),
	"_omp/settings/get": () => settingsGetLocal(),
	"_omp/settings/set": p => settingsSetLocal(p),
	"_omp/approval/setMode": p => bridge.setApprovalMode({ mode: p.mode }),
	"_omp/serviceTier/set": p => bridge.setServiceTier({ serviceTier: p.serviceTier }),
	"_omp/advisor/status": () => ({ active: false, cards: [] }),
	"_omp/memory/query": p => queryMemoryLocal(p),
	"_omp/automations/list": () => listAutomationsLocal(),
	"_omp/automations/save": p => saveAutomationLocal(p),
	"_omp/automations/toggle": p => toggleAutomationLocal(p),
	"_omp/automations/delete": p => deleteAutomationLocal(p),
	"_omp/automations/run": p => runAutomationLocal(p),
	"_omp/relays/list": async () => ({ relays: await listRelays() }),
	"_omp/relays/wake": p => wakeRelayProfile(p.email ?? p.port ?? p.query),
	"_omp/agents-md/get": async p => {
		const paths = agentsMdPaths(p.cwd);
		const [globalContent, projectContent] = await Promise.all([
			fsp.readFile(paths.global, "utf8").catch(() => ""),
			fsp.readFile(paths.project, "utf8").catch(() => ""),
		]);
		const scope = p.scope === "project" ? "project" : "global";
		return {
			scope,
			path: scope === "project" ? paths.project : paths.global,
			content: scope === "project" ? projectContent : globalContent,
			global: { path: paths.global, content: globalContent },
			project: { path: paths.project, content: projectContent },
		};
	},
	"_omp/agents-md/save": async p => {
		const paths = agentsMdPaths(p.cwd);
		const target =
			typeof p.path === "string" && p.path
				? path.resolve(expandHome(p.path))
				: p.scope === "project"
					? paths.project
					: paths.global;
		await fsp.mkdir(path.dirname(target), { recursive: true });
		await fsp.writeFile(target, String(p.content ?? ""), "utf8");
		return { success: true, path: target };
	},
	"_omp/files/list": p => listFilesLocal(p),
	"omp/files": p => listFilesLocal(p),
	"_omp/files/read": async p => {
		const target = path.resolve(expandHome(String(p.path ?? "")));
		return { path: target, content: await fsp.readFile(target, "utf8") };
	},
	"_omp/files/write": async p => {
		const target = path.resolve(expandHome(String(p.path ?? "")));
		await fsp.mkdir(path.dirname(target), { recursive: true });
		await fsp.writeFile(target, String(p.content ?? ""), "utf8");
		broadcast("file-changed", { path: target });
		return { success: true, path: target };
	},
	"_omp/sessions/search": async p => ({ results: await searchSessionsLocal(p.query, p.cwd, p.limit) }),
	"_omp/sessions/delete": async p => ({ success: await deleteSessionLocal(String(p.sessionId)) }),
	"_omp/sessions/rename": async p => ({
		success: await renameSessionLocal(String(p.sessionId), String(p.title)),
		title: p.title,
	}),
	"_omp/sessions/listAll": async p => {
		await sessionIndex.ensureInitialScan();
		const limit = typeof p.limit === "number" ? p.limit : 1000;
		const list = sessionIndex.list();
		return { sessions: list.slice(0, limit).map(toSessionInfo), total: list.length };
	},
	"_omp/chats/byCwd": async p => {
		await sessionIndex.ensureInitialScan();
		const cwd = path.resolve(expandHome(String(p.cwd ?? "")));
		const limit = typeof p.limit === "number" ? p.limit : 100;
		return {
			sessions: sessionIndex
				.list()
				.filter(e => e.cwd === cwd)
				.slice(0, limit)
				.map(toSessionInfo),
		};
	},
	"_omp/projects/list": async () => ({ projects: buildProjects() }),
	"_omp/subagents/list": p => querySubagentsLocal(p),
	"_omp/subagents/transcript": p => subagentTranscriptLocal(p),
	"_omp/subagents/control": () => ({
		success: false,
		unsupported: true,
		error: "Subagent control needs omp with _omp/subagents/control",
	}),
	"_omp/jobs/list": () => ({ jobs: jobsFromTerminals(), services: [] }),
	"_omp/jobs/output": p => {
		const tab = terminals.list().find(t => t.id === p.jobId);
		return { output: tab?.output ?? "", truncated: false, exitCode: tab?.exitCode ?? undefined };
	},
	"_omp/jobs/kill": p => {
		terminals.kill(String(p.jobId));
		return { success: true };
	},
	"_omp/usage": () => ({ reports: [] }),
	"_omp/browser/annotationMode": p => {
		const guest = activeGuest();
		if (guest) guest.send("omp-browser:set-annotation-mode", { enabled: Boolean(p.enabled) });
		return { success: Boolean(guest) };
	},
};

/** Methods served locally first: they are authoritative on this machine and need no agent round-trip. */
const LOCAL_FIRST = new Set([
	"_omp/git/status",
	"_omp/git/diff",
	"_omp/git/stage",
	"_omp/git/commit",
	"_omp/git/branches",
	"_omp/git/worktrees",
	"omp/files",
	"omp/skills",
	"_omp/files/list",
	"_omp/files/read",
	"_omp/files/write",
	"_omp/relays/list",
	"_omp/relays/wake",
	"_omp/approval/setMode",
	"_omp/serviceTier/set",
	"_omp/browser/annotationMode",
	"_omp/automations/save",
	"_omp/automations/toggle",
	"_omp/automations/list",
	"_omp/automations/delete",
	"_omp/automations/run",
	"_omp/agents-md/get",
	"_omp/agents-md/save",
]);

async function acpExt(method, params = {}) {
	const safeParams = isObject(params) ? params : {};
	const childId = String(safeParams.subagentId ?? safeParams.id ?? "");
	if (Object.hasOwn(store.data.backgroundSessions, childId)) {
		const association = store.data.backgroundSessions[childId];
		let child = runtimes.get(childId);
		if (method === "_omp/subagents/transcript") {
			if (!child?.timelineLoaded) {
				await bridge.loadSession(childId, association.cwd, false);
				child = runtimes.get(childId);
			}
			if (!child) return { success: false, error: "Background session is unavailable." };
			return {
				transcript: child.timeline
					.map(item => `## ${item.kind}\n${item.text || item.outputText || item.title || ""}`)
					.join("\n\n"),
			};
		}
		if (method === "_omp/subagents/control") {
			if (!child?.acpLoaded || child.offline || child.acpGeneration !== acp.generation) {
				return {
					success: false,
					error: "Background session is not connected. Open its preview before controlling it.",
				};
			}
			if (safeParams.action === "kill") {
				await bridge.cancelTurn(childId);
				return { success: true };
			}
			if (safeParams.action === "steer") {
				return bridge.sendPrompt({ sessionId: childId, text: String(safeParams.message || ""), mode: "steer" });
			}
			return { success: false, error: "This background session supports Steer and Stop." };
		}
	}
	const result = await dispatchLocalOrAcpExt({
		method,
		params: safeParams,
		localExt: LOCAL_EXT,
		localFirst: LOCAL_FIRST,
		acp,
		isMethodNotFound,
	});
	if (method === "_omp/subagents/list" && isObject(result) && !result.unsupported) {
		const parentId = String(safeParams.sessionId || store.data.activeSessionId);
		const children = backgroundSessionRows(
			store.data.backgroundSessions,
			parentId,
			runtimes,
			acp.connected ? acp.generation : -1,
			store.data.sessionTitles,
		);
		return { ...result, subagents: [...(result.subagents || []), ...children] };
	}
	return result;
}

// ─── Prompt building ──────────────────────────────────────────────────────────

const IMAGE_EXTENSIONS = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);

async function buildPromptBlocks(text, attachments) {
	const blocks = [];
	if (text) blocks.push({ type: "text", text });
	for (const attachment of Array.isArray(attachments) ? attachments : []) {
		if (!isObject(attachment)) continue;
		const name = String(attachment.name ?? "attachment");
		if (typeof attachment.dataUrl === "string" && attachment.dataUrl.startsWith("data:")) {
			const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(attachment.dataUrl);
			if (match) {
				const mime = match[1] || "text/plain";
				const isBase64 = Boolean(match[2]);
				const payload = match[3];
				if (mime.startsWith("image/")) {
					blocks.push({
						type: "image",
						mimeType: mime,
						data: isBase64 ? payload : Buffer.from(decodeURIComponent(payload), "utf8").toString("base64"),
					});
					continue;
				}
				const content = isBase64 ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload);
				blocks.push({
					type: "resource",
					resource: {
						uri: attachment.path
							? pathToFileURL(path.resolve(expandHome(attachment.path))).href
							: `omp-desktop://${attachment.kind ?? "file"}/${encodeURIComponent(name)}`,
						text: content,
						mimeType: mime,
					},
				});
				continue;
			}
		}
		if (typeof attachment.path === "string" && attachment.path) {
			const abs = path.resolve(expandHome(attachment.path));
			const st = await fsp.stat(abs).catch(() => null);
			const uri = pathToFileURL(abs).href;
			const imageMime = IMAGE_EXTENSIONS.get(path.extname(abs).toLowerCase());
			if (st?.isFile() && imageMime && st.size <= 20 * 1024 * 1024) {
				blocks.push({ type: "image", mimeType: imageMime, data: (await fsp.readFile(abs)).toString("base64") });
				continue;
			}
			if (st?.isFile() && st.size <= 512 * 1024) {
				const textContent = await readTextIfReasonable(abs);
				if (textContent !== null) {
					blocks.push({
						type: "resource",
						resource: { uri, text: textContent, mimeType: attachment.mimeType || "text/plain" },
					});
					continue;
				}
			}
			blocks.push({
				type: "resource_link",
				uri,
				name,
				size: st?.size ?? null,
				mimeType: attachment.mimeType ?? null,
			});
			continue;
		}
		blocks.push({ type: "text", text: `[${attachment.kind ?? "attachment"}: ${name}]` });
	}
	if (blocks.length === 0) blocks.push({ type: "text", text: "" });
	return blocks;
}

function extractMentions(text) {
	const mentions = new Set();
	for (const match of String(text ?? "").matchAll(/(?:^|\s)([@$][\w./~-]+)/g)) mentions.add(match[1]);
	return Array.from(mentions);
}

// ─── ACP session lifecycle helpers ────────────────────────────────────────────

async function ensureAcpSession(rt) {
	return ensureAcpSessionSerialized({
		rt,
		acp,
		resolveCwd,
		applySessionSetup,
		resetTimeline,
		finalizeAllStreaming,
		emitTimelineReset,
		runtimes,
	});
}

function beginTurn(rt, userItem) {
	finalizeAssistant(rt);
	rt.currentPlanId = null;
	rt.currentUserId = null;
	pushItem(rt, userItem);
	rt.activeTurns += 1;
	const entry = sessionIndex.get(rt.sessionId);
	if (entry && (!entry.title || entry.title === "New chat") && !store.data.sessionTitles[rt.sessionId]) {
		entry.title = firstLine(userItem.text, 60) || "New chat";
	}
	sessionIndex.touch(rt.sessionId);
	setSessionStatus(rt, "running");
}

function endTurn(rt, stopReason, err) {
	rt.activeTurns = Math.max(0, rt.activeTurns - 1);
	rt.lastStopReason = stopReason;
	finalizeAssistant(rt);
	if (err) {
		pushItem(rt, {
			kind: "assistant",
			id: genId("assistant-error"),
			text: `**omp error:** ${errorMessage(err)}`,
			thoughtText: "",
			isThinking: false,
			isStreaming: false,
			timestamp: Date.now(),
		});
	}
	sessionIndex.touch(rt.sessionId);
	if (store.data.activeSessionId !== rt.sessionId && !store.data.unreadSessionIds.includes(rt.sessionId)) {
		store.update({ unreadSessionIds: [...store.data.unreadSessionIds, rt.sessionId] });
	}
	if (rt.activeTurns === 0 && rt.backgroundRequest) {
		// Report the real ending of a background request in the thread that started it.
		const parent = runtimes.get(rt.backgroundRequest.parentId);
		const item = parent?.itemIndex.get(rt.backgroundRequest.itemId);
		if (item && settleBackgroundRequestItem(item, { stopReason, error: err ? errorMessage(err) : undefined })) {
			queueItemEmit(parent, item);
		}
	}
	if (rt.activeTurns === 0) {
		for (const item of rt.toolItems.values()) {
			if (item.status === "in_progress") {
				item.status = err || stopReason === "cancelled" ? "failed" : "completed";
				item.completedAt = Date.now();
				queueItemEmit(rt, item);
			}
		}
		setSessionStatus(rt, err ? "error" : "idle", { stopReason, error: err ? errorMessage(err) : undefined });
		if (!err) notifyIfUnfocused("omp finished", sessionIndex.get(rt.sessionId)?.title ?? "Turn complete");
	}
}

async function applyPendingDefaults(rt) {
	const { defaultModelId, defaultThinkingId } = store.data;
	for (const [kind, value] of [
		["model", defaultModelId],
		["thinking", defaultThinkingId],
	]) {
		if (!value) continue;
		const option = findConfigOption(rt.configOptions, kind);
		if (!option || option.currentValue === value) continue;
		try {
			const res = await acp.request(
				"session/set_config_option",
				{ sessionId: rt.sessionId, configId: option.id, value },
				30_000,
			);
			if (Array.isArray(res?.configOptions)) {
				rt.configOptions = res.configOptions;
				setGlobalConfigOptions(res.configOptions);
			}
		} catch {
			// keep the agent's own default
		}
	}
}

/** Side effects of one background request for `startBackgroundRequest` (electron/multitask-interaction.mjs). */
function backgroundRequestIo(rt, sessionId, params) {
	const sourceId = () => rt.acpSessionId || sessionId;
	return {
		base: bootstrapModes(rt).currentModeId,
		offline: rt.offline,
		offlineError: acp.lastError || "omp acp is unavailable.",
		capabilities: () => (acp.connected ? ompCapabilities(acp.initializeResult) : null),
		connect: () => ensureAcpSession(rt),
		overlayActive: () => bootstrapModes(rt).activeOverlays.includes("multitask"),
		enableOverlay: () => bridge.setOverlay({ sessionId, overlay: "multitask", enabled: true }),
		genId: () => genId("background"),
		now: () => Date.now(),
		feedback: item => {
			if (rt.itemIndex.has(item.id)) queueItemEmit(rt, item);
			else pushItem(rt, item);
		},
		forkChild: async item => {
			const fork = await acp.request(
				"session/fork",
				{ sessionId: sourceId(), cwd: rt.cwd, mcpServers: [], _meta: { ompIndependent: true } },
				300_000,
			);
			if (!fork?.sessionId || fork.sessionId === sourceId()) {
				throw new Error("Backend did not create an independent background session.");
			}
			const child = getOrCreateRuntime(fork.sessionId, rt.cwd);
			applySessionSetup(child, fork);
			child.acpLoaded = true;
			child.acpGeneration = acp.generation;
			child.backgroundRequest = { parentId: sessionId, itemId: item.id };
			store.data.backgroundSessions[child.sessionId] = {
				parentId: sessionId,
				sourceSessionId: sourceId(),
				cwd: rt.cwd,
			};
			store.data.sessionTitles[child.sessionId] = item.title;
			store.scheduleSave();
			sessionIndex.upsertLive({ sessionId: child.sessionId, cwd: child.cwd, title: item.title });
			return child.sessionId;
		},
		promptChild: childId => bridge.sendPrompt({ ...params, sessionId: childId, mode: "send" }),
		transferQueued: async childId => {
			const child = runtimes.get(childId);
			const transferId = crypto.randomUUID();
			child.queuedTransferToken = transferId;
			beginTurn(child, { kind: "user", id: genId("user"), text: params.queuedText, timestamp: Date.now() });
			try {
				const result = await dispatchQueuedMultitask(acp.request.bind(acp), {
					sessionId: sourceId(),
					text: params.queuedText,
					childSessionId: childId,
					transferId,
				});
				if (!result?.accepted) {
					child.queuedTransferToken = null;
					endTurn(child, "error", new Error(result?.error || "Queued request was not accepted."));
					return {
						accepted: false,
						error: result?.error || "Queued request was not accepted; original queue restored.",
					};
				}
				child.admissionUncertain = false;
				return { accepted: true };
			} catch (error) {
				if (child.activeTurns > 0) {
					if (!child.queuedTransferToken || error.queueRestored) {
						child.queuedTransferToken = null;
						endTurn(child, "error", error);
					} else if (!child.queuedAdmissionObserved) {
						child.admissionUncertain = true;
					}
				}
				throw error;
			}
		},
		// A child that never took the work is closed and removed so a retry does not leave an empty twin.
		discardChild: async childId => {
			await bridge.deleteSession(childId, { backgroundRequests: "keep" });
		},
	};
}

function makeOfflineRuntime(cwd, reason) {
	const sessionId = `local-${uuidv7()}`;
	const rt = getOrCreateRuntime(sessionId, cwd);
	rt.offline = true;
	rt.timelineLoaded = true;
	pushItem(rt, {
		kind: "assistant",
		id: genId("assistant-offline"),
		text: `**omp acp is not available.** ${reason}\n\nCheck that \`${OMP_BIN} acp\` starts in a terminal; the desktop reconnects automatically.`,
		thoughtText: "",
		isThinking: false,
		isStreaming: false,
		timestamp: Date.now(),
	});
	return rt;
}

// ─── Webview guests ───────────────────────────────────────────────────────────

const guests = new Set();
let lastGuest = null;

function activeGuest() {
	if (lastGuest && !lastGuest.isDestroyed()) return lastGuest;
	for (const guest of guests) if (!guest.isDestroyed()) return guest;
	return null;
}

function attachGuest(guest) {
	guests.add(guest);
	lastGuest = guest;
	const markActive = () => {
		lastGuest = guest;
	};
	guest.on("focus", markActive);
	guest.on("did-start-loading", markActive);
	guest.on("destroyed", () => {
		guests.delete(guest);
		if (lastGuest === guest) lastGuest = null;
	});
	guest.setWindowOpenHandler(({ url, disposition }) => {
		if (/^(https?|file|about|data):/i.test(url)) broadcast("browser-open-tab", { url, disposition });
		return { action: "deny" };
	});
	guest.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown" || !input.alt) return;
		const history = guest.navigationHistory;
		if (input.key === "ArrowLeft" && history.canGoBack()) {
			history.goBack();
			event.preventDefault();
		} else if (input.key === "ArrowRight" && history.canGoForward()) {
			history.goForward();
			event.preventDefault();
		}
	});
	guest.on("context-menu", (_event, params) => {
		const history = guest.navigationHistory;
		const template = [];
		if (params.linkURL) {
			template.push(
				{
					label: "Open Link in New Tab",
					click: () => broadcast("browser-open-tab", { url: params.linkURL, disposition: "background-tab" }),
				},
				{ label: "Open Link in System Browser", click: () => shell.openExternal(params.linkURL).catch(() => {}) },
				{ label: "Copy Link", click: () => clipboard.writeText(params.linkURL) },
				{ type: "separator" },
			);
		}
		if (params.selectionText) template.push({ label: "Copy", role: "copy" }, { type: "separator" });
		if (params.isEditable) template.push({ label: "Paste", role: "paste" }, { type: "separator" });
		template.push(
			{ label: "Back", enabled: history.canGoBack(), click: () => history.goBack() },
			{ label: "Forward", enabled: history.canGoForward(), click: () => history.goForward() },
			{ label: "Reload", click: () => guest.reload() },
			{ type: "separator" },
			{ label: "Inspect Element", click: () => guest.inspectElement(params.x, params.y) },
		);
		Menu.buildFromTemplate(template).popup();
	});
}

// ─── Bridge implementation (OmpDesktopBridge) ─────────────────────────────────

function resolveCwd(cwd) {
	const candidate = path.resolve(expandHome(cwd || store.data.activeCwd || HOME));
	return fs.existsSync(candidate) ? candidate : HOME;
}

const bridge = {
	async getBootstrapState() {
		refreshRelaysIfStale();
		return buildBootstrap();
	},

	async windowControl(action) {
		const win = mainWindow;
		if (!win || win.isDestroyed()) return;
		switch (action) {
			case "minimize":
				win.minimize();
				break;
			case "maximize":
				if (win.isMaximized()) win.unmaximize();
				else win.maximize();
				break;
			case "close":
				win.close();
				break;
			case "toggleDevTools":
				win.webContents.toggleDevTools();
				break;
		}
	},
	async uiClick(x, y) {
		const win = mainWindow;
		if (!win || win.isDestroyed()) return { ok: false };
		const ix = Math.round(Number(x) || 0);
		const iy = Math.round(Number(y) || 0);
		win.webContents.sendInputEvent({ type: "mouseMove", x: ix, y: iy });
		win.webContents.sendInputEvent({ type: "mouseDown", x: ix, y: iy, button: "left", clickCount: 1 });
		win.webContents.sendInputEvent({ type: "mouseUp", x: ix, y: iy, button: "left", clickCount: 1 });
		return { ok: true, x: ix, y: iy };
	},

	async uiKey(keyCode) {
		const win = mainWindow;
		if (!win || win.isDestroyed()) return { ok: false };
		win.webContents.sendInputEvent({ type: "keyDown", keyCode: String(keyCode) });
		win.webContents.sendInputEvent({ type: "keyUp", keyCode: String(keyCode) });
		return { ok: true, keyCode };
	},
	async uiEval(code) {
		const win = mainWindow;
		if (!win || win.isDestroyed()) return null;
		return win.webContents.executeJavaScript(String(code), true);
	},
	async emitUiEvent(type, payload) {
		broadcast(String(type), payload);
		return { ok: true };
	},
	async setTheme(theme) {
		const next = theme === "light" ? "light" : "dark";
		store.data.ui.theme = next;
		store.scheduleSave();
		nativeTheme.themeSource = next;
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.setBackgroundColor(next === "light" ? "#ffffff" : "#121212");
			mainWindow.webContents.send("codex_desktop:system-theme-variant-updated", next);
		}
		scheduleBootstrapEmit();
	},

	async saveUiState(patch) {
		if (!isObject(patch)) return;
		const st = store.data;
		for (const key of Object.keys(DEFAULT_UI)) {
			if (patch[key] !== undefined) st.ui[key] = patch[key];
		}
		if (typeof patch.activeSessionId === "string") st.activeSessionId = patch.activeSessionId;
		if (typeof patch.activeCwd === "string") st.activeCwd = patch.activeCwd;
		if (Array.isArray(patch.pinnedSessionIds)) st.pinnedSessionIds = patch.pinnedSessionIds.map(String);
		if (["always-ask", "auto", "yolo"].includes(patch.approvalMode)) st.approvalMode = patch.approvalMode;
		if (["default", "fast", "ultrafast"].includes(patch.serviceTier)) st.serviceTier = patch.serviceTier;
		// Desktop-only routing preference; it is never written to the agent's own configuration.
		if (["steer", "background"].includes(patch.multitaskEnterWhileBusy)) {
			st.multitaskEnterWhileBusy = patch.multitaskEnterWhileBusy;
			scheduleBootstrapEmit();
		}
		if (Array.isArray(patch.pages)) st.pages = patch.pages;
		if (Array.isArray(patch.projects)) {
			st.projects = patch.projects
				.filter(p => isObject(p) && typeof p.id === "string")
				.map(p => {
					const prior = st.projects.find(x => x.id === p.id);
					return {
						id: p.id,
						name: typeof p.name === "string" ? p.name : (prior?.name ?? p.id),
						rootPaths: Array.isArray(p.rootPaths) ? p.rootPaths.map(String) : (prior?.rootPaths ?? []),
						collapsed: Boolean(p.collapsed),
						badge: p.badge ?? prior?.badge,
						source: prior?.source ?? "desktop",
					};
				});
		}
		if (typeof patch.theme === "string") nativeTheme.themeSource = st.ui.theme === "light" ? "light" : "dark";
		store.scheduleSave();
	},

	async pickDirectory(defaultPath) {
		const options = {
			title: "Choose a project folder",
			defaultPath: defaultPath ? expandHome(defaultPath) : store.data.activeCwd || HOME,
			properties: ["openDirectory", "createDirectory"],
		};
		const result =
			mainWindow && !mainWindow.isDestroyed()
				? await dialog.showOpenDialog(mainWindow, options)
				: await dialog.showOpenDialog(options);
		return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
	},

	async createSession(cwd, projectId) {
		await ready;
		const targetCwd = resolveCwd(cwd);
		let rt;
		try {
			await acp.ensureReady();
			const res = await acp.request("session/new", { cwd: targetCwd, mcpServers: [] }, 300_000);
			rt = getOrCreateRuntime(res.sessionId, targetCwd);
			rt.cwd = targetCwd;
			applySessionSetup(rt, res);
			rt.acpLoaded = true;
			rt.acpGeneration = acp.generation;
			rt.timelineLoaded = true;
			await applyPendingDefaults(rt);
		} catch (err) {
			rt = makeOfflineRuntime(targetCwd, errorMessage(err));
		}
		sessionIndex.upsertLive({ sessionId: rt.sessionId, cwd: targetCwd, title: "New chat", projectId });
		store.update({ activeSessionId: rt.sessionId, activeCwd: targetCwd });
		const bootstrap = await buildBootstrap();
		broadcast("bootstrap-update", bootstrap);
		emitTimelineReset(rt);
		return { sessionId: rt.sessionId, bootstrap };
	},

	async loadSession(sessionId, cwd, select = true) {
		await ready;
		const entry = await sessionIndex.resolve(sessionId);
		const rt = getOrCreateRuntime(sessionId, cwd || entry?.cwd);
		if (!rt.cwd || (entry?.cwd && !cwd)) rt.cwd = entry?.cwd || resolveCwd(cwd);
		if (select) {
			const unread = store.data.unreadSessionIds.filter(id => id !== sessionId);
			store.update({ activeSessionId: sessionId, activeCwd: rt.cwd, unreadSessionIds: unread });
			scheduleBootstrapEmit();
		}
		if (rt.offline || (rt.timelineLoaded && rt.acpLoaded && rt.acpGeneration === acp.generation)) {
			return { sessionId, timeline: rt.timeline };
		}
		if (rt.loadPromise) return rt.loadPromise;
		rt.loadPromise = (async () => {
			let loadError = null;
			try {
				await acp.ensureReady();
				resetTimeline(rt);
				rt.replaying = true;
				const res = await acp.request("session/load", { sessionId, cwd: rt.cwd, mcpServers: [] }, 0);
				applySessionSetup(rt, res);
				rt.acpLoaded = true;
				rt.acpGeneration = acp.generation;
			} catch (err) {
				loadError = err;
			} finally {
				rt.replaying = false;
			}
			if (loadError || rt.timeline.length === 0) {
				let local = await parseSessionFileTimeline(entry?.file);
				if (local.length === 0) {
					local = await parseCodexRolloutTimeline(sessionId);
				}
				if (local.length > 0 || loadError) {
					resetTimeline(rt);
					for (const item of local) {
						rt.timeline.push(item);
						rt.itemIndex.set(item.id, item);
						if (item.kind === "tool_call") rt.toolItems.set(item.toolCallId, item);
					}
				}
			}
			finalizeAllStreaming(rt);
			rt.timelineLoaded = true;
			emitTimelineReset(rt);
			scheduleBootstrapEmit();
			return { sessionId, timeline: rt.timeline };
		})().finally(() => {
			rt.loadPromise = null;
		});
		return rt.loadPromise;
	},

	async forkSession(sessionId, cwd) {
		await ready;
		const entry = await sessionIndex.resolve(sessionId);
		const sourceCwd = resolveCwd(cwd || entry?.cwd);
		const title = `Fork: ${store.data.sessionTitles[sessionId] || entry?.title || "session"}`;
		let newId;
		try {
			const res = await acp.request("session/fork", { sessionId, cwd: sourceCwd, mcpServers: [] }, 300_000);
			newId = res.sessionId;
			const rt = getOrCreateRuntime(newId, sourceCwd);
			applySessionSetup(rt, res);
			rt.acpLoaded = true;
			rt.acpGeneration = acp.generation;
			sessionIndex.upsertLive({ sessionId: newId, cwd: sourceCwd, title });
		} catch {
			newId = await forkSessionLocal(sessionId);
		}
		store.data.sessionTitles[newId] = title;
		store.scheduleSave();
		scheduleBootstrapEmit();
		return { sessionId: newId };
	},

	async deleteSession(sessionId, options) {
		await ready;
		// Running background requests are never dropped silently: the caller decides to cancel or keep them.
		const deletion = planParentDeletion(
			store.data.backgroundSessions,
			sessionId,
			runtimes,
			acp.connected ? acp.generation : -1,
			store.data.sessionTitles,
			options?.backgroundRequests,
		);
		if (deletion.needsConfirmation) {
			return { success: false, needsConfirmation: true, runningBackgroundRequests: deletion.running };
		}
		for (const childId of deletion.cancel) await bridge.cancelTurn(childId).catch(() => {});
		const rt = runtimes.get(sessionId);
		if (rt?.acpLoaded) {
			await acp.request("session/close", { sessionId }, 10_000).catch(() => {});
		}
		let success = false;
		if (!rt?.offline) {
			const res = await acp.request("_omp/sessions/delete", { sessionId }, 30_000).catch(() => null);
			success = Boolean(isObject(res) && res.success);
			if (!success) success = await deleteSessionLocal(sessionId).catch(() => false);
		} else {
			success = true;
		}
		runtimes.delete(sessionId);
		sessionIndex.remove(sessionId);
		const st = store.data;
		delete st.sessionTitles[sessionId];
		delete st.backgroundSessions[sessionId];
		for (const [id, association] of Object.entries(st.backgroundSessions)) {
			if (association.parentId === sessionId) delete st.backgroundSessions[id];
		}
		st.pinnedSessionIds = st.pinnedSessionIds.filter(id => id !== sessionId);
		st.unreadSessionIds = st.unreadSessionIds.filter(id => id !== sessionId);
		if (st.activeSessionId === sessionId) st.activeSessionId = "";
		store.scheduleSave();
		scheduleBootstrapEmit();
		return { success };
	},

	async renameSession(sessionId, title) {
		await ready;
		const clean = firstLine(title, 200);
		if (!clean) return { success: false };
		store.data.sessionTitles[sessionId] = clean;
		store.scheduleSave();
		sessionIndex.setTitle(sessionId, clean);
		const rt = runtimes.get(sessionId);
		if (rt) rt.title = clean;
		let success = false;
		if (!rt?.offline) {
			const res = await acp.request("_omp/sessions/rename", { sessionId, title: clean }, 30_000).catch(() => null);
			success = Boolean(isObject(res) && res.success);
			if (!success) success = await renameSessionLocal(sessionId, clean).catch(() => false);
		}
		scheduleBootstrapEmit();
		// The desktop title override is always stored; `persisted` reports whether the session file was rewritten too.
		return { success: true, persisted: success };
	},

	async pinSession(sessionId, pinned) {
		await ready;
		const set = new Set(store.data.pinnedSessionIds);
		if (pinned) set.add(sessionId);
		else set.delete(sessionId);
		store.update({ pinnedSessionIds: Array.from(set) });
		scheduleBootstrapEmit();
		return { pinnedSessionIds: store.data.pinnedSessionIds };
	},

	async searchSessions(query, cwd) {
		await ready;
		const remote = await acp.request("_omp/sessions/search", { query, cwd, limit: 50 }, 30_000).catch(() => null);
		if (isObject(remote) && Array.isArray(remote.results) && remote.results.length > 0) return remote.results;
		return searchSessionsLocal(query, cwd, 50);
	},

	async acpExt(method, params) {
		await ready;
		return acpExt(String(method), params);
	},

	async sendPrompt(params) {
		await ready;
		const sessionId = String(params?.sessionId ?? "");
		const text = String(params?.text ?? "");
		const attachments = Array.isArray(params?.attachments) ? params.attachments : [];
		const rt = getOrCreateRuntime(sessionId);
		const modeState = bootstrapModes(rt);
		// The same routing table the composer used (electron/prompt-routing.mjs), re-evaluated against the
		// main process's own view of the turn: a turn that started meanwhile still reaches this session.
		const route = routePrompt({
			requested: params?.mode ?? "send",
			running: rt.activeTurns > 0,
			base: modeState.currentModeId,
			overlays: modeState.activeOverlays,
			enterWhileBusy: store.data.multitaskEnterWhileBusy,
		});
		if (route.error) return { outcome: "rejected", error: route.error };
		const mode = route.mode;
		if (mode === "background") {
			return startBackgroundRequest(backgroundRequestIo(rt, sessionId, params), {
				text,
				queuedText: params?.queuedText,
			});
		}
		const userItem = {
			kind: "user",
			id: genId("user"),
			text,
			attachments: attachments.length > 0 ? attachments : undefined,
			mentions: extractMentions(text),
			timestamp: Date.now(),
		};
		if (rt.offline) {
			beginTurn(rt, userItem);
			endTurn(
				rt,
				"refusal",
				new Error(acp.lastError || "omp acp is not available; start a new chat once it reconnects."),
			);
			return { stopReason: "refusal", outcome: "offline" };
		}
		try {
			await ensureAcpSession(rt);
		} catch (err) {
			beginTurn(rt, userItem);
			endTurn(rt, "refusal", err);
			return { stopReason: "refusal", outcome: "failed" };
		}
		let wireText = text;
		if (rt.codexSeedTranscript) {
			wireText = `${rt.codexSeedTranscript}\n\n${text}`;
			rt.codexSeedTranscript = null;
		}
		const prompt = await buildPromptBlocks(wireText, attachments);
		const running = rt.activeTurns > 0;
		const wireSessionId = rt.acpSessionId || sessionId;
		if ((mode === "steer" || mode === "queue") && running) {
			const steeringParams = { sessionId: wireSessionId, prompt };
			if (mode === "queue") steeringParams._meta = { steering: { queue: "followUp" } };
			const res = await acp.request("_session/steering", steeringParams, 60_000);
			if (isObject(res) && res.outcome === "injected") {
				userItem.steered = true;
				userItem.queue = mode === "queue" ? "followUp" : "steer";
				rt.currentUserId = null;
				pushItem(rt, userItem);
				return { outcome: "injected", userItemId: userItem.id };
			}
			if (!isObject(res) || res.outcome !== "promptRequired") {
				return {
					outcome: "rejected",
					error: `Backend did not accept ${mode}. Parent execution was left unchanged.`,
				};
			}
		}
		const admitted = Promise.withResolvers();
		rt.promptAccepted = () => admitted.resolve({ outcome: "started", sessionId, userItemId: userItem.id });
		beginTurn(rt, userItem);
		const turn = acp.request("session/prompt", { sessionId: wireSessionId, prompt }, 0).then(
			res => ({ ...settlePromptResponse(rt, res, endTurn), userItemId: userItem.id }),
			err => {
				endTurn(rt, "error", err);
				return { stopReason: "error", outcome: "failed", error: errorMessage(err) };
			},
		);
		return Promise.race([admitted.promise, turn]).finally(() => {
			rt.promptAccepted = null;
		});
	},

	async cancelTurn(sessionId) {
		await ready;
		cancelPendingForSession(sessionId);
		const rt = runtimes.get(sessionId);
		if (!rt || rt.offline) return;
		await acp.notify("session/cancel", { sessionId: rt.acpSessionId || sessionId });
	},

	async setConfigOption(params) {
		await ready;
		const sessionId = String(params?.sessionId ?? "");
		const configId = String(params?.configId ?? "");
		const value = String(params?.value ?? "");
		if (configId === "mode") {
			await bridge.setExtendedMode({ sessionId, mode: value });
			return;
		}
		if (configId === "model") store.update({ defaultModelId: value });
		if (configId === "thinking") store.update({ defaultThinkingId: value });
		const rt = sessionId ? runtimes.get(sessionId) : undefined;
		if (rt && !rt.offline) {
			const option = findConfigOption(rt.configOptions, configId);
			const wireId = option?.id ?? configId;
			try {
				await ensureAcpSession(rt);
				const res = await acp.request(
					"session/set_config_option",
					{ sessionId: rt.acpSessionId || sessionId, configId: wireId, value },
					60_000,
				);
				if (Array.isArray(res?.configOptions)) {
					rt.configOptions = res.configOptions;
					setGlobalConfigOptions(res.configOptions);
				}
			} catch {
				if (option && option.type === "select") option.currentValue = value;
			}
		} else {
			const option = findConfigOption(lastGlobalConfigOptions, configId);
			if (option && option.type === "select") option.currentValue = value;
		}
		scheduleBootstrapEmit();
	},

	async setApprovalMode(params) {
		await ready;
		const mode = ["always-ask", "auto", "yolo"].includes(params?.mode) ? params.mode : store.data.approvalMode;
		store.update({ approvalMode: mode });
		if (acp.connected && !acp.isUnsupported("_omp/approval/setMode")) {
			acp.request("_omp/approval/setMode", { sessionId: params?.sessionId, mode }, 15_000).catch(err => {
				if (isMethodNotFound(err)) acp.markUnsupported("_omp/approval/setMode");
			});
		}
		// Settle requests that the new mode would have approved on its own.
		for (const [key, pending] of Array.from(pendingPermissions.entries())) {
			const toolCall = { kind: pending.item.toolName, rawInput: pending.item.rawInput };
			const option = pickAutoApproveOption(mode, toolCall, pending.item.options);
			if (option) resolvePermission(key, option.optionId);
		}
		scheduleBootstrapEmit();
		return { mode };
	},

	async setServiceTier(params) {
		await ready;
		const serviceTier = ["default", "fast", "ultrafast"].includes(params?.serviceTier)
			? params.serviceTier
			: store.data.serviceTier;
		store.update({ serviceTier });
		if (acp.connected && !acp.isUnsupported("_omp/serviceTier/set")) {
			acp.request("_omp/serviceTier/set", { sessionId: params?.sessionId, serviceTier }, 15_000).catch(err => {
				if (isMethodNotFound(err)) acp.markUnsupported("_omp/serviceTier/set");
			});
		}
		scheduleBootstrapEmit();
		return { serviceTier };
	},

	async setOverlay(params) {
		await ready;
		const { overlay, enabled } = params ?? {};
		if (!["multitask", "psi"].includes(overlay) || typeof enabled !== "boolean") {
			throw new Error("Invalid overlay request");
		}
		const sessionId = String(params?.sessionId ?? "");
		const rt = runtimes.get(sessionId);
		if (!rt || rt.offline) throw new Error("Overlay requires an active session");
		await ensureAcpSession(rt);
		const response = await acp.request(
			"session/set_config_option",
			{
				sessionId: rt.acpSessionId || sessionId,
				configId: overlay,
				value: enabled,
			},
			60_000,
		);
		if (Array.isArray(response?.configOptions)) {
			applyModeUpdate(rt, { sessionUpdate: "config_option_update", configOptions: response.configOptions });
		}
		scheduleBootstrapEmit();
	},

	async setExtendedMode(params) {
		await ready;
		const sessionId = String(params?.sessionId ?? "");
		if (!["default", "plan", "vibe", "goal", "loop"].includes(params?.mode)) throw new Error("Invalid base mode");
		const mode = params.mode;
		const rt = sessionId ? runtimes.get(sessionId) : undefined;
		if (!rt || rt.offline) return;
		try {
			await transitionSessionMode({
				rt,
				sessionId,
				mode,
				acp,
				ensureAcpSession,
				onConfigOptions: options => setGlobalConfigOptions(options),
				fallbackModes: lastGlobalModes,
				fallbackCommands: lastGlobalCommands,
			});
		} finally {
			scheduleBootstrapEmit();
		}
	},

	async respondPermission(params) {
		await ready;
		const key = String(params?.requestId ?? "");
		const optionId = String(params?.optionId ?? "");
		resolvePermission(key, optionId);
	},

	async respondElicitation(params) {
		await ready;
		const key = String(params?.requestId ?? "");
		const action = ["accept", "decline", "cancel"].includes(params?.action) ? params.action : "cancel";
		const success = resolveElicitation(key, action, isObject(params?.content) ? params.content : undefined);
		return { success, ...(success ? {} : { error: "Plan approval request is no longer pending." }) };
	},

	gitStatus: cwd => gitStatus(cwd),
	gitDiff: params => gitDiff(params ?? {}),
	gitStage: params => gitStage(params ?? {}),
	gitCommit: params => gitCommit(params ?? {}),
	gitBranches: params => gitBranches(params ?? {}),
	gitWorktrees: params => gitWorktrees(params ?? {}),

	async terminalCreate(params) {
		return terminals.createInteractive(isObject(params) ? params : {});
	},
	async terminalWrite(params) {
		terminals.write(String(params?.id ?? ""), String(params?.data ?? ""));
	},
	async terminalResize(params) {
		terminals.resize(String(params?.id ?? ""), params?.cols, params?.rows);
	},
	async terminalKill(params) {
		terminals.killOrRemove(String(params?.id ?? ""));
	},
	async terminalList() {
		return terminals.list();
	},

	async savePage(page) {
		await ready;
		if (!isObject(page) || typeof page.id !== "string") return store.data.pages;
		const next = { ...page, updatedAt: Date.now() };
		const pages = store.data.pages.filter(p => p.id !== page.id);
		pages.unshift(next);
		store.update({ pages });
		if (typeof next.filePath === "string" && next.filePath) {
			const markdown = pageToMarkdown(next);
			const target = path.resolve(expandHome(next.filePath));
			await fsp.mkdir(path.dirname(target), { recursive: true });
			await fsp.writeFile(target, markdown, "utf8");
		}
		return pages;
	},

	async deletePage(pageId) {
		await ready;
		const pages = store.data.pages.filter(p => p.id !== pageId);
		store.update({ pages });
		return pages;
	},

	async listRelays() {
		const relays = await listRelays();
		scheduleBootstrapEmit();
		return relays;
	},

	wakeRelayProfile: emailOrPort => wakeRelayProfile(emailOrPort),

	async captureWebviewScreenshot(rect) {
		const guest = activeGuest();
		const target = guest ?? mainWindow?.webContents;
		if (!target || target.isDestroyed()) return {};
		const area =
			isObject(rect) && rect.width > 0 && rect.height > 0
				? {
						x: Math.round(rect.x),
						y: Math.round(rect.y),
						width: Math.round(rect.width),
						height: Math.round(rect.height),
					}
				: undefined;
		const image = area ? await target.capturePage(area) : await target.capturePage();
		return { dataUrl: image.isEmpty() ? undefined : image.toDataURL() };
	},
};

function pageToMarkdown(page) {
	const lines = [`# ${page.title || "Untitled"}`, ""];
	for (const block of Array.isArray(page.blocks) ? page.blocks : []) {
		const text = String(block.text ?? "");
		switch (block.type) {
			case "h1":
				lines.push(`# ${text}`);
				break;
			case "h2":
				lines.push(`## ${text}`);
				break;
			case "h3":
				lines.push(`### ${text}`);
				break;
			case "todo":
				lines.push(`- [${block.checked ? "x" : " "}] ${text}`);
				break;
			case "bullet":
				lines.push(`- ${text}`);
				break;
			case "code":
				lines.push("```", text, "```");
				break;
			case "callout":
				lines.push(`> 💡 ${text}`);
				break;
			default:
				lines.push(text);
		}
		lines.push("");
	}
	return lines.join("\n");
}

async function callBridge(method, args) {
	if (!Object.hasOwn(bridge, method) || typeof bridge[method] !== "function") {
		throw new Error(`Unknown omp-desktop bridge method: ${method}`);
	}
	return bridge[method](...(Array.isArray(args) ? args : []));
}

// ─── Codex Desktop compatibility IPC ──────────────────────────────────────────

function showContextMenu(sender, options) {
	const items = isObject(options) && Array.isArray(options.items) ? options.items : [];
	if (items.length === 0) return Promise.resolve(null);
	const { promise, resolve } = Promise.withResolvers();
	let selected = null;
	const template = items.map(item =>
		item?.type === "separator"
			? { type: "separator" }
			: {
					label: String(item?.label ?? item?.id ?? ""),
					enabled: item?.enabled !== false,
					click: () => {
						selected = item?.id ?? item?.label ?? null;
					},
				},
	);
	const win = BrowserWindow.fromWebContents(sender) ?? mainWindow;
	Menu.buildFromTemplate(template).popup({
		window: win ?? undefined,
		callback: () => setImmediate(() => resolve(selected)),
	});
	return promise;
}

async function handleViewMessage(message) {
	if (!isObject(message)) return null;
	switch (message.type) {
		case "open-external":
		case "open-in-browser":
			if (typeof message.url === "string") await shell.openExternal(message.url);
			return { ok: true };
		case "show-item-in-folder":
			if (typeof message.path === "string") shell.showItemInFolder(expandHome(message.path));
			return { ok: true };
		case "open-path":
			if (typeof message.path === "string") return { ok: (await shell.openPath(expandHome(message.path))) === "" };
			return { ok: false };
		case "window-control":
			await bridge.windowControl(message.action);
			return { ok: true };
		default:
			return { ok: true, ignored: message.type };
	}
}

function registerIpc() {
	ipcMain.handle("omp-desktop:invoke", async (_event, request) => {
		const method = isObject(request) ? String(request.method ?? "") : "";
		const args = isObject(request) && Array.isArray(request.args) ? request.args : [];
		return callBridge(method, args);
	});

	ipcMain.on("codex_desktop:get-initial-sidebar-bootstrap", event => {
		event.returnValue = lastBootstrap;
	});
	ipcMain.on("codex_desktop:get-system-theme-variant", event => {
		event.returnValue = store.data?.ui.theme ?? "dark";
	});
	ipcMain.on("codex_desktop:get-build-flavor", event => {
		event.returnValue = "prod";
	});
	ipcMain.on("codex_desktop:get-sentry-init-options", event => {
		event.returnValue = { appVersion: APP_VERSION, sessionId: APP_SESSION_ID, buildFlavor: "prod" };
	});
	ipcMain.on("codex_desktop:get-shared-object-snapshot", event => {
		event.returnValue = {};
	});
	ipcMain.on("codex_desktop:get-browser-annotation-api-policy", event => {
		event.returnValue = { enabled: true };
	});
	ipcMain.on("codex_desktop:get-browser-webmcp-policy", event => {
		event.returnValue = { enabled: false };
	});
	ipcMain.on("codex_desktop:start-file-drag", (event, file) => {
		try {
			event.sender.startDrag({ file: expandHome(String(file)), icon: DRAG_ICON });
			event.returnValue = true;
		} catch {
			event.returnValue = false;
		}
	});
	ipcMain.on("codex_desktop:start-link-drag", () => {});
	ipcMain.on("codex_desktop:chunked-message-ack", () => {});
	ipcMain.on("codex_desktop:browser-page-event", (_event, payload) => {
		broadcast("browser-page-event", payload);
	});
	ipcMain.handle("codex_desktop:message-from-view", (_event, message) => handleViewMessage(message));
	ipcMain.handle("codex_desktop:show-context-menu", (event, _target, options) =>
		showContextMenu(event.sender, options),
	);
	ipcMain.handle("codex_desktop:get-fast-mode-rollout-metrics", () => ({}));
	ipcMain.handle("codex_desktop:connect-git-worker", () => false);
	ipcMain.handle("codex_desktop:trigger-sentry-test", () => null);
	ipcMain.handle("codex_desktop:browser-sidebar-runtime-message", (event, message) => {
		if (!isObject(message)) return null;
		if (message.type === "browser-sidebar-runtime-mouse-navigation") {
			const history = event.sender.navigationHistory;
			if (message.direction === "back" && history.canGoBack()) history.goBack();
			if (message.direction === "forward" && history.canGoForward()) history.goForward();
			return { ok: true };
		}
		broadcast("browser-runtime-message", message);
		return { ok: true };
	});
}

// ─── Loopback HTTP / SSE server for browser clients ──────────────────────────

let httpServer = null;
let httpPort = 0;

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".woff2": "font/woff2",
};

function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
	res.end(payload);
}

async function serveStatic(res, file) {
	try {
		const data = await fsp.readFile(file);
		res.writeHead(200, {
			"Content-Type": MIME_TYPES[path.extname(file)] ?? "application/octet-stream",
			"Cache-Control": "no-cache",
		});
		res.end(data);
	} catch {
		res.writeHead(404);
		res.end("Not found");
	}
}

function readRequestBody(req, limit = 64 * 1024 * 1024) {
	const { promise, resolve, reject } = Promise.withResolvers();
	const chunks = [];
	let size = 0;
	req.on("data", chunk => {
		size += chunk.length;
		if (size > limit) {
			reject(new Error("Request body too large"));
			req.destroy();
			return;
		}
		chunks.push(chunk);
	});
	req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
	req.on("error", reject);
	return promise;
}

function startHttpServer() {
	const allowedHosts = () => new Set([`127.0.0.1:${httpPort}`, `localhost:${httpPort}`]);
	const allowedOrigins = () => new Set([`http://127.0.0.1:${httpPort}`, `http://localhost:${httpPort}`]);
	httpServer = http.createServer(async (req, res) => {
		// DNS-rebinding and CSRF guard: only same-origin loopback callers.
		if (!allowedHosts().has(String(req.headers.host ?? ""))) {
			res.writeHead(403);
			res.end("Forbidden host");
			return;
		}
		const origin = req.headers.origin;
		if (origin && !allowedOrigins().has(origin)) {
			res.writeHead(403);
			res.end("Forbidden origin");
			return;
		}
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${httpPort}`);
		try {
			if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
				await serveStatic(res, INDEX_HTML);
				return;
			}
			if (req.method === "GET" && url.pathname.startsWith("/dist/")) {
				const file = path.resolve(DIST_DIR, `.${decodeURIComponent(url.pathname.slice(5))}`);
				if (!file.startsWith(`${DIST_DIR}${path.sep}`)) {
					res.writeHead(403);
					res.end("Forbidden path");
					return;
				}
				await serveStatic(res, file);
				return;
			}
			if (req.method === "GET" && url.pathname === "/health") {
				sendJson(res, 200, { ok: true, connected: acp.connected, acpPid: acp.pid, version: APP_VERSION });
				return;
			}
			if (req.method === "GET" && url.pathname === "/events") {
				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-store",
					Connection: "keep-alive",
				});
				res.write("retry: 1500\n\n");
				sseClients.add(res);
				const heartbeat = setInterval(() => res.write(": ping\n\n"), 20_000);
				req.on("close", () => {
					clearInterval(heartbeat);
					sseClients.delete(res);
				});
				if (lastBootstrap)
					res.write(`data: ${JSON.stringify({ type: "bootstrap-update", payload: lastBootstrap })}\n\n`);
				return;
			}
			if (req.method === "POST" && url.pathname === "/invoke") {
				const body = JSON.parse(await readRequestBody(req));
				const method = String(body?.method ?? "");
				const args = Array.isArray(body?.args) ? body.args : [];
				try {
					const result = await callBridge(method, args);
					sendJson(res, 200, { ok: true, result: result ?? null });
				} catch (err) {
					sendJson(res, 200, { ok: false, error: errorMessage(err) });
				}
				return;
			}
			res.writeHead(404);
			res.end("Not found");
		} catch (err) {
			if (!res.headersSent) sendJson(res, 500, { ok: false, error: errorMessage(err) });
			else res.end();
		}
	});
	httpServer.on("error", err => console.error("[omp-desktop] HTTP server error:", err));
	httpServer.listen(Number(process.env.OMP_DESKTOP_PORT || 0), "127.0.0.1", () => {
		const address = httpServer.address();
		httpPort = typeof address === "object" && address ? address.port : 0;
		const info = {
			port: httpPort,
			url: `http://127.0.0.1:${httpPort}/`,
			pid: process.pid,
			version: APP_VERSION,
			startedAt: new Date().toISOString(),
		};
		writeFileAtomic(SERVER_FILE, `${JSON.stringify(info, null, "\t")}\n`).catch(err =>
			console.error("[omp-desktop] could not write desktop-server.json:", err),
		);
	});
}

// ─── Main window ──────────────────────────────────────────────────────────────

function initialWindowBounds() {
	const saved = store.data.windowBounds;
	const primary = screen.getPrimaryDisplay().workArea;
	const width = Math.min(1918, primary.width);
	const height = Math.min(1172, primary.height);
	if (isObject(saved) && saved.width >= 960 && saved.height >= 640) {
		const display = screen.getDisplayMatching(saved);
		const area = display.workArea;
		const visible =
			saved.x < area.x + area.width &&
			saved.x + saved.width > area.x &&
			saved.y < area.y + area.height &&
			saved.y + saved.height > area.y;
		if (visible) return { ...saved, maximized: Boolean(saved.maximized) };
	}
	return { width, height, maximized: false };
}

function createMainWindow() {
	const bounds = initialWindowBounds();
	mainWindow = new BrowserWindow({
		x: bounds.x,
		y: bounds.y,
		width: bounds.width,
		height: bounds.height,
		minWidth: 960,
		minHeight: 640,
		frame: false,
		titleBarStyle: "hidden",
		backgroundColor: store.data.ui.theme === "light" ? "#ffffff" : "#121212",
		autoHideMenuBar: true,
		show: false,
		title: "OMP Desktop",
		webPreferences: {
			preload: MAIN_PRELOAD,
			contextIsolation: true,
			nodeIntegration: false,
			webviewTag: true,
			sandbox: false,
			spellcheck: true,
		},
	});
	// `--hidden` (login autostart): keep the app warm without a window; the next launch or
	// `omp-desktop --council` (second-instance) shows it. maximize() would map the window, so it waits for show.
	const startHidden = process.argv.includes("--hidden");
	if (bounds.maximized) {
		if (startHidden) mainWindow.once("show", () => mainWindow?.maximize());
		else mainWindow.maximize();
	}
	council?.attachWindow(mainWindow, "main");
	mainWindow.once("ready-to-show", () => {
		if (!startHidden) mainWindow?.show();
	});

	let boundsTimer = null;
	const saveBounds = () => {
		clearTimeout(boundsTimer);
		boundsTimer = setTimeout(() => {
			if (!mainWindow || mainWindow.isDestroyed()) return;
			const b = mainWindow.getNormalBounds();
			store.update({ windowBounds: { ...b, maximized: mainWindow.isMaximized() } });
		}, 400);
	};
	mainWindow.on("resize", saveBounds);
	mainWindow.on("move", saveBounds);
	mainWindow.on("maximize", saveBounds);
	mainWindow.on("unmaximize", saveBounds);
	mainWindow.on("closed", () => {
		mainWindow = null;
	});

	const wc = mainWindow.webContents;
	wc.setWindowOpenHandler(({ url }) => {
		if (/^https?:/i.test(url)) broadcast("browser-open-tab", { url, disposition: "foreground-tab" });
		return { action: "deny" };
	});
	wc.on("will-navigate", (event, url) => {
		if (url !== wc.getURL()) {
			event.preventDefault();
			if (/^https?:/i.test(url)) broadcast("browser-open-tab", { url, disposition: "foreground-tab" });
		}
	});
	wc.on("will-attach-webview", (event, webPreferences, params) => {
		delete webPreferences.preloadURL;
		webPreferences.preload = BROWSER_PRELOAD;
		webPreferences.contextIsolation = true;
		webPreferences.nodeIntegration = false;
		webPreferences.nodeIntegrationInSubFrames = false;
		webPreferences.sandbox = false;
		webPreferences.webSecurity = true;
		webPreferences.navigateOnDragDrop = true;
		if (!params.partition) params.partition = "persist:omp-browser";
		const src = String(params.src ?? "");
		if (src && !/^(https?|file|about|data|blob|chrome):/i.test(src)) event.preventDefault();
	});
	wc.on("did-attach-webview", (_event, guest) => attachGuest(guest));
	wc.on("before-input-event", (event, input) => {
		if (input.type === "keyDown" && input.key === "F12") {
			wc.toggleDevTools();
			event.preventDefault();
		}
	});
	wc.on("render-process-gone", (_event, details) => {
		console.error("[omp-desktop] renderer gone:", details.reason);
		if (details.reason !== "clean-exit" && mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.reload();
		}
	});

	mainWindow.loadFile(INDEX_HTML).catch(err => console.error("[omp-desktop] failed to load index.html:", err));
}

// ─── App lifecycle ────────────────────────────────────────────────────────────

const ready = (async () => {
	await app.whenReady();
	await store.load();
	nativeTheme.themeSource = store.data.ui.theme === "light" ? "light" : "dark";
	lastGlobalConfigOptions = store.data.lastConfigOptions;
	lastGlobalCommands = store.data.lastCommands;
})();

ready
	.then(() => {
		Menu.setApplicationMenu(null);
		registerIpc();
		council = registerCouncil({
			app,
			ipcMain,
			BrowserWindow,
			dialog,
			shell,
			contentTracing,
			indexHtml: INDEX_HTML,
			preloadPath: MAIN_PRELOAD,
		});
		createMainWindow();
		startHttpServer();
		sessionIndex
			.ensureInitialScan()
			.then(() => scheduleBootstrapEmit())
			.catch(() => {});
		listRelays()
			.then(() => scheduleBootstrapEmit())
			.catch(() => {});
		acp.ensureReady()
			.then(async () => {
				await bootstrapStartupSession({
					store,
					acp,
					sessionIndex,
					getOrCreateRuntime,
					ensureAcpSession,
					applySessionSetup: applySessionBootstrap,
					scheduleBootstrapEmit,
					defaultCwd: store.data.activeCwd || HOME,
				});
			})
			.catch(err => {
				console.error("[omp-desktop] omp acp unavailable:", errorMessage(err));
				scheduleBootstrapEmit();
			});
	})
	.catch(err => {
		console.error("[omp-desktop] startup failed:", err);
		dialog.showErrorBox("omp Desktop failed to start", errorMessage(err));
		app.quit();
	});

app.on("second-instance", (_event, argv) => {
	if (mainWindow && !mainWindow.isDestroyed()) {
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.show();
		mainWindow.focus();
	}
	council?.handleArgv(argv);
});

app.on("activate", () => {
	if (!mainWindow && app.isReady()) createMainWindow();
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

let shuttingDown = false;
app.on("before-quit", () => {
	if (shuttingDown) return;
	shuttingDown = true;
	store.flushSync();
	sessionIndex.stop();
	terminals.killAll();
	acp.stop();
	council?.shutdown();
	for (const res of sseClients) res.end();
	httpServer?.close();
	try {
		const info = JSON.parse(fs.readFileSync(SERVER_FILE, "utf8"));
		if (info?.pid === process.pid) fs.rmSync(SERVER_FILE, { force: true });
	} catch {
		// nothing to clean up
	}
});

process.on("unhandledRejection", reason => {
	console.error("[omp-desktop] unhandled rejection:", reason);
});
