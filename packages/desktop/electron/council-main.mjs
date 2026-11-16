// Council section of omp Desktop — Electron main-process side.
// Serves the council renderer over dedicated Electron IPC channels ("omp-council:*") only; nothing is exposed on the
// desktop's loopback HTTP bridge. Every handler checks that the caller is a trusted council webContents (main window or
// call PiP), top frame, showing the packaged index.html. Presence-tier calls carry a PresenceProof minted here only after
// an OS-originated click/Enter/Space on that webContents (council-presence.mjs).

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { downloadAvatar, listAvatars } from "./council-avatars.mjs";
import { CouncilCache } from "./council-cache.mjs";
import { CouncilIpcClient, CouncilIpcError, councilRoot } from "./council-ipc-client.mjs";
import {
	PresenceAuthority,
	controlsSetTier,
	councilSettingsTier,
	isElevatedTier,
	polkitCheck,
	tierOf,
} from "./council-presence.mjs";
import * as crypto from "node:crypto";

const ELEVATED_TIMEOUT_MS = 130_000;
/** A rebuilt subscription replays nothing by itself; spacing rebuilds keeps a misbehaving daemon from a reconnect loop. */
const RESYNC_MIN_INTERVAL_MS = 10_000;
/** Managed by the desktop main process or bench-only; never callable from a renderer. */
const CONNECTION_METHODS = new Set([
	"council.hello",
	"council.presence.register",
	"council.events.subscribe",
	"council.bench.injectAudio",
]);
const OPENABLE_EXTENSIONS = new Set([
	".md",
	".txt",
	".json",
	".jsonl",
	".pdf",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif",
	".html",
	".wav",
	".webm",
	".ogg",
	".mp3",
	".csv",
]);
const ATTACHMENT_MIME = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".pdf": "application/pdf",
	".md": "text/markdown",
	".txt": "text/plain",
	".json": "application/json",
	".csv": "text/csv",
	".wav": "audio/wav",
	".webm": "audio/webm",
	".ogg": "audio/ogg",
	".mp3": "audio/mpeg",
	".vrm": "model/gltf-binary",
};
const PICKER_FILTERS = {
	attachments: [],
	"avatar-image": [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
	"avatar-vrm": [{ name: "VRM", extensions: ["vrm"] }],
	"voice-reference": [{ name: "Audio", extensions: ["wav", "ogg", "mp3", "webm", "flac"] }],
};
/** Import pickers by source: council archives are `OCAR` files (.ocar); ChatGPT/Claude exports are JSON or ZIP. */
const IMPORT_FILTERS = {
	council: [{ name: "Council archive", extensions: ["ocar"] }],
	chatgpt: [{ name: "ChatGPT export", extensions: ["json", "zip"] }],
	claude: [{ name: "Claude export", extensions: ["json", "zip"] }],
};

function mimeFor(file) {
	return ATTACHMENT_MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function serializeError(err) {
	if (err instanceof CouncilIpcError) return { code: err.code, message: err.message, data: err.data };
	return { code: "error", message: err instanceof Error ? err.message : String(err) };
}

/** Reads Omarchy's current theme (mode + palette) so the council token system follows it. */
export function readOmarchyTheme(home = os.homedir()) {
	const file = path.join(home, ".local", "state", "omarchy", "current", "theme", "colors.toml");
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const values = {};
	for (const line of text.split("\n")) {
		const match = /^\s*([a-z_]+)\s*=\s*"([^"]*)"/.exec(line);
		if (match) values[match[1]] = match[2];
	}
	let mode = values.mode === "light" || values.mode === "dark" ? values.mode : null;
	if (!mode && fs.existsSync(path.join(path.dirname(file), "light.mode"))) mode = "light";
	const hex = v => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined);
	return {
		mode: mode ?? "dark",
		accent: hex(values.accent),
		background: hex(values.background),
		foreground: hex(values.foreground),
		red: hex(values.red),
		green: hex(values.green),
		yellow: hex(values.yellow),
	};
}

export function registerCouncil({
	app,
	ipcMain,
	BrowserWindow,
	dialog,
	shell,
	contentTracing,
	indexHtml,
	preloadPath,
}) {
	const env = process.env;
	const indexUrl = pathToFileURL(indexHtml).href;
	const userData = app.getPath("userData");
	const cache = new CouncilCache(path.join(userData, "council"), "main");
	const initialInstall =
		cache.snapshot.settings.install === "local" ? "local" : env.OMP_COUNCIL_INSTALL === "local" ? "local" : "main";
	cache.setInstall(initialInstall);
	const presence = new PresenceAuthority();
	const client = new CouncilIpcClient({ install: initialInstall, env, presenceKey: presence.keyBase64 });
	const windows = new Map(); // webContents.id → { win, role, callId? }
	let pipWindow = null;
	let theme = readOmarchyTheme();
	let tracing = null;
	const perfMarks = [];

	if (env.OMP_COUNCIL_PERF_TRACE && contentTracing) {
		tracing = contentTracing
			.startRecording({
				included_categories: [
					"devtools.timeline",
					"blink.user_timing",
					"loading",
					"v8.execute",
					"toplevel",
					"disabled-by-default-devtools.timeline",
				],
			})
			.catch(() => null);
	}

	function broadcast(channel, payload) {
		for (const { win } of windows.values()) {
			if (!win.isDestroyed()) win.webContents.send(channel, payload);
		}
	}

	function trusted(event) {
		const wc = event.sender;
		const entry = windows.get(wc.id);
		if (!entry || entry.win.isDestroyed()) throw new Error("council: untrusted sender");
		if (event.senderFrame && event.senderFrame !== wc.mainFrame) throw new Error("council: subframe denied");
		if (!wc.getURL().startsWith(indexUrl)) throw new Error("council: unexpected document");
		return entry;
	}

	function handle(channel, fn) {
		ipcMain.handle(channel, async (event, payload) => {
			let entry;
			try {
				entry = trusted(event);
			} catch (err) {
				return { ok: false, error: serializeError(err) };
			}
			try {
				return { ok: true, result: await fn(entry, isObject(payload) ? payload : {}, event.sender) };
			} catch (err) {
				return { ok: false, error: serializeError(err) };
			}
		});
	}

	client.on("state", state => broadcast("omp-council:connection", state));
	client.on("event", event => {
		cache.applyEvent(event);
		broadcast("omp-council:event", event);
	});
	client.on("online", () => {
		void flushOutbox();
	});
	let lastResyncAt = 0;
	/** Rebuilds the daemon subscription; reconnecting makes every renderer refresh its state (online transition). */
	function resync() {
		const now = Date.now();
		if (now - lastResyncAt < RESYNC_MIN_INTERVAL_MS) return false;
		lastResyncAt = now;
		client.reconnect();
		return true;
	}
	client.on("desync", () => {
		resync();
	});

	async function flushOutbox() {
		for (const params of [...cache.outbox]) {
			try {
				const message = await client.request("council.chat.send", params);
				cache.applyMessage(message);
				await cache.acknowledge(params.clientMessageId);
				broadcast("omp-council:outbox-ack", { clientMessageId: params.clientMessageId, message });
			} catch (err) {
				if (err instanceof CouncilIpcError && err.code === "offline") return;
				await cache.acknowledge(params.clientMessageId);
				broadcast("omp-council:outbox-ack", {
					clientMessageId: params.clientMessageId,
					error: serializeError(err),
				});
			}
		}
	}

	async function request(method, params, options) {
		const result = await client.request(method, params, options);
		cache.applyResult(method, params, result);
		return result;
	}

	/** Static tier, escalated for controls.set / settings.set from the daemon's current values (never renderer data). */
	async function effectiveTier(method, params) {
		const tier = tierOf(method);
		if (method === "council.controls.set") {
			const current = await client.request(
				"council.controls.get",
				params.personaId ? { personaId: params.personaId } : {},
			);
			return controlsSetTier(current, params.controls ?? {});
		}
		if (method === "council.settings.set") {
			const current = await client.request("council.settings.get", {});
			return councilSettingsTier(current, params.settings ?? {});
		}
		return tier;
	}

	/** A recent trusted gesture in a council window that holds the user's focus right now (A12, see consume()). */
	function consumePresence(wc) {
		const entry = windows.get(wc.id);
		return presence.consume(wc.id, !!entry && !entry.win.isDestroyed() && entry.win.isFocused());
	}

	async function elevated(entry, wc, method, params, { consumed = false } = {}) {
		const tier = await effectiveTier(method, params);
		if (!tier) throw new CouncilIpcError(-32601, `unknown council method ${method}`);
		if (!consumed && !consumePresence(wc)) {
			throw new CouncilIpcError("presence_no_input", "presence requires a click or Enter in the council window");
		}
		if (tier === "relax_privacy" || tier === "consent") {
			broadcast("omp-council:polkit", { method, state: "pending" });
			const check = await polkitCheck();
			broadcast("omp-council:polkit", { method, state: check.ok ? "granted" : "denied" });
			if (!check.ok) throw new CouncilIpcError(-32003, "polkit authorization denied", { reason: check.reason });
		}
		const proof = presence.prove(method, params);
		return request(method, params, {
			presence: proof,
			timeoutMs: isElevatedTier(tier) && tier !== "presence" ? ELEVATED_TIMEOUT_MS : 30_000,
		});
	}

	handle("omp-council:bootstrap", entry => ({
		role: entry.role,
		call: entry.call ?? null,
		snapshot: cache.snapshot,
		connection: client.state,
		theme,
		platform: process.platform,
	}));

	handle("omp-council:call", async (entry, { method, params = {}, attachPresence = false }, wc) => {
		if (typeof method !== "string" || !method.startsWith("council.")) throw new Error("council: bad method");
		const tier = tierOf(method);
		if (!tier) throw new CouncilIpcError(-32601, `unknown council method ${method}`);
		if (isElevatedTier(tier)) throw new CouncilIpcError(-32004, `${method} needs presence; use presence()`);
		if (CONNECTION_METHODS.has(method)) {
			throw new Error("council: connection methods are managed by the desktop");
		}
		if (tierOf(method) === "act" && (await effectiveTier(method, params)) !== "act") {
			throw new CouncilIpcError(-32004, `${method} relaxes privacy here; use presence()`);
		}
		const proof = attachPresence && consumePresence(wc) ? presence.prove(method, params) : undefined;
		if (method === "council.chat.send") {
			await cache.enqueue(params);
			try {
				const message = await request(method, params, { presence: proof });
				await cache.acknowledge(params.clientMessageId);
				return message;
			} catch (err) {
				if (!(err instanceof CouncilIpcError && (err.code === "offline" || err.code === "timeout"))) {
					await cache.acknowledge(params.clientMessageId);
				}
				throw err;
			}
		}
		return request(method, params, { presence: proof });
	});

	handle("omp-council:presence", (entry, { method, params = {} }, wc) => {
		if (typeof method !== "string") throw new Error("council: bad method");
		return elevated(entry, wc, method, params);
	});

	handle("omp-council:presence-with-dialog", async (entry, { method, params = {}, dialog: kind, title }, wc) => {
		if (method !== "council.memory.export" && method !== "council.memory.import")
			throw new Error("council: dialog not allowed");
		if (!consumePresence(wc)) throw new CouncilIpcError("presence_no_input", "presence requires a click");
		const win = entry.win;
		let chosen;
		if (kind === "save") {
			const res = await dialog.showSaveDialog(win, {
				title,
				defaultPath: path.join(os.homedir(), `council-archive-${new Date().toISOString().slice(0, 10)}.ocar`),
				filters: IMPORT_FILTERS.council,
			});
			chosen = res.canceled ? null : res.filePath;
		} else {
			const res = await dialog.showOpenDialog(win, {
				title,
				properties: ["openFile"],
				filters: IMPORT_FILTERS[params.source] ?? IMPORT_FILTERS.council,
			});
			chosen = res.canceled ? null : res.filePaths[0];
		}
		if (!chosen) return { canceled: true };
		return elevated(entry, wc, method, { ...params, path: chosen }, { consumed: true });
	});

	handle("omp-council:retry", () => {
		client.retryNow();
		return client.state;
	});

	handle("omp-council:resync", () => ({ resynced: resync() }));

	handle("omp-council:set-install", ({ role }, { install }) => {
		if (role !== "main") throw new Error("council: only the main window may switch installs");
		if (install !== "main" && install !== "local") throw new Error("council: invalid install");
		cache.setInstall(install);
		cache.setSetting("install", install);
		client.setInstall(install);
		return { install, snapshot: cache.snapshot };
	});

	handle("omp-council:pick-files", async (entry, { kind }) => {
		const filters = PICKER_FILTERS[kind];
		if (!filters) throw new Error("council: bad picker kind");
		const res = await dialog.showOpenDialog(entry.win, {
			properties: kind === "attachments" ? ["openFile", "multiSelections"] : ["openFile"],
			filters,
		});
		if (res.canceled) return [];
		return res.filePaths.map(file => ({ path: file, mime: mimeFor(file), name: path.basename(file) }));
	});

	handle("omp-council:save-voice-note", async (_entry, { bytes, mime }) => {
		if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) throw new Error("council: bad audio");
		const buffer = Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
		if (buffer.length === 0 || buffer.length > 50 * 1024 * 1024) throw new Error("council: audio size out of range");
		const ext = mime === "audio/ogg" ? ".ogg" : ".webm";
		const dir = path.join(userData, "council", "voice-notes");
		await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, `${Date.now().toString(36)}-${crypto.randomUUID()}${ext}`);
		await fsp.writeFile(file, buffer, { mode: 0o600 });
		return { path: file };
	});

	handle("omp-council:open-path", async (_entry, { path: target, reveal }) => {
		if (typeof target !== "string" || !path.isAbsolute(target)) throw new Error("council: bad path");
		if (reveal || !OPENABLE_EXTENSIONS.has(path.extname(target).toLowerCase())) {
			shell.showItemInFolder(target);
			return { revealed: true };
		}
		const error = await shell.openPath(target);
		if (error) throw new Error(error);
		return { opened: true };
	});

	handle("omp-council:pip", (entry, { action, callId, chatId, startedAt, title }) => {
		if (action === "open") {
			if (typeof callId !== "string" || callId.length > 200) throw new Error("council: bad call id");
			if (typeof chatId !== "string" || chatId.length > 200) throw new Error("council: bad chat id");
			const call = { callId, chatId, startedAt: typeof startedAt === "number" ? startedAt : Date.now() };
			openPip(call, typeof title === "string" ? title.slice(0, 60) : "");
			return { open: true };
		}
		if (action === "close") {
			if (pipWindow && !pipWindow.isDestroyed()) pipWindow.close();
			return { open: false };
		}
		if (action === "expand") {
			const main = [...windows.values()].find(w => w.role === "main");
			if (main && !main.win.isDestroyed()) {
				main.win.show();
				main.win.focus();
				main.win.webContents.send("omp-council:open-call", { callId: entry.call?.callId ?? callId });
			}
			if (pipWindow && !pipWindow.isDestroyed()) pipWindow.close();
			return { open: false };
		}
		throw new Error("council: bad pip action");
	});

	handle("omp-council:perf-mark", async (_entry, { name, atEpochMs }) => {
		if (typeof name !== "string" || typeof atEpochMs !== "number") return null;
		const processStartEpochMs = performance.timeOrigin;
		perfMarks.push({ name, atEpochMs, sinceProcessStartMs: Math.round(atEpochMs - processStartEpochMs) });
		if (name === "chatlist-painted" && env.OMP_COUNCIL_PERF_TRACE && tracing) {
			const traceFile = env.OMP_COUNCIL_PERF_TRACE;
			await tracing;
			tracing = null;
			const written = await contentTracing.stopRecording(traceFile).catch(() => null);
			await fsp.writeFile(
				`${traceFile}.marks.json`,
				JSON.stringify({ processStartEpochMs, marks: perfMarks, trace: written }, null, "\t"),
			);
		}
		return { sinceProcessStartMs: perfMarks.at(-1).sinceProcessStartMs };
	});

	handle("omp-council:avatar-catalog", () => listAvatars(env));

	const avatarDownloads = new Map();
	handle("omp-council:avatar-download", ({ role }, { id }) => {
		if (role !== "main") throw new Error("council: downloads start from the main window");
		if (typeof id !== "string") throw new Error("council: bad avatar id");
		let pending = avatarDownloads.get(id);
		if (!pending) {
			pending = downloadAvatar(id, { env, onProgress: p => broadcast("omp-council:avatar-progress", p) }).finally(
				() => avatarDownloads.delete(id),
			);
			avatarDownloads.set(id, pending);
		}
		return pending;
	});

	handle("omp-council:clear-cache", async () => {
		cache.setInstall(cache.snapshot.install === "main" ? "local" : "main");
		cache.setInstall(client.install);
		await cache.flush();
		await fsp.rm(path.join(userData, "council", "voice-notes"), { recursive: true, force: true });
		return { snapshot: cache.snapshot };
	});

	// `omp-desktop --council` (from `omp council open` or the bar indicator) opens the Council section. On first
	// launch the renderer collects the request once it mounts; a running app receives it via second-instance argv.
	let openRequested = process.argv.includes("--council");
	handle("omp-council:take-open-request", ({ role }) => {
		if (role !== "main") return { council: false };
		const council = openRequested;
		openRequested = false;
		return { council };
	});

	function handleArgv(argv) {
		if (!Array.isArray(argv) || !argv.includes("--council")) return;
		const main = [...windows.values()].find(w => w.role === "main" && !w.win.isDestroyed());
		if (!main) {
			openRequested = true;
			return;
		}
		if (main.win.isMinimized()) main.win.restore();
		main.win.show();
		main.win.focus();
		main.win.webContents.send("omp-council:open-section", { section: "council" });
	}

	function openPip(call, personaName) {
		if (pipWindow && !pipWindow.isDestroyed()) {
			pipWindow.focus();
			return;
		}
		const lightTheme = theme?.mode === "light";
		pipWindow = new BrowserWindow({
			width: 360,
			height: 480,
			minWidth: 240,
			minHeight: 320,
			frame: false,
			alwaysOnTop: true,
			skipTaskbar: true,
			title: `Council PiP — ${personaName}`,
			backgroundColor: lightTheme ? "#f5f5f7" : "#000000",
			show: false,
			webPreferences: {
				preload: preloadPath,
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: false,
				additionalArguments: ["--omp-council-role=pip"],
			},
		});
		attachWindow(pipWindow, "pip", call);
		pipWindow.on("page-title-updated", event => event.preventDefault());
		pipWindow.once("ready-to-show", () => pipWindow?.showInactive());
		pipWindow.on("closed", () => {
			pipWindow = null;
			broadcast("omp-council:pip-state", { open: false });
		});
		pipWindow.loadFile(indexHtml).catch(() => {});
		broadcast("omp-council:pip-state", { open: true, callId: call.callId });
	}

	function attachWindow(win, role = "main", call) {
		const wc = win.webContents;
		const id = wc.id;
		windows.set(id, { win, role, call });
		wc.on("input-event", (_event, input) => presence.noteInput(id, input));
		// Losing focus drops any pending gesture: it can no longer authorise a call.
		win.on("blur", () => presence.forget(id));
		win.on("closed", () => {
			windows.delete(id);
			presence.forget(id);
		});
	}

	let themeTimer = null;
	try {
		const watchDir = path.join(os.homedir(), ".local", "state", "omarchy", "current");
		if (fs.existsSync(watchDir)) {
			fs.watch(watchDir, { persistent: false }, () => {
				clearTimeout(themeTimer);
				themeTimer = setTimeout(() => {
					theme = readOmarchyTheme();
					broadcast("omp-council:theme", theme);
				}, 200);
			});
		}
	} catch {
		// Omarchy not present: the council follows the desktop theme.
	}

	client.start();

	return {
		attachWindow,
		handleArgv,
		shutdown() {
			cache.flushSync();
			client.stop();
		},
	};
}
