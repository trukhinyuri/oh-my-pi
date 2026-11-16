"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

const preloadStartedAtMs = typeof performance !== "undefined" ? performance.timeOrigin : Date.now();
const appSessionId = `omp-desktop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const sharedObjectCache = Object.create(null);
let currentThemeVariant = "dark";
const themeListeners = new Set();

function invoke(method, args = []) {
	return ipcRenderer.invoke("omp-desktop:invoke", { method, args });
}

ipcRenderer.on("omp-desktop:event", (_event, payload) => {
	if (payload && payload.type === "bootstrap-update" && payload.payload && payload.payload.theme) {
		const nextTheme = payload.payload.theme === "light" ? "light" : "dark";
		if (nextTheme !== currentThemeVariant) {
			currentThemeVariant = nextTheme;
			for (const cb of themeListeners) {
				try {
					cb(currentThemeVariant);
				} catch {
					// ignore listener error
				}
			}
		}
	}
});

ipcRenderer.on("codex_desktop:message-for-view", (_event, payload) => {
	if (payload && payload.type === "shared-object-updated" && payload.key) {
		sharedObjectCache[payload.key] = payload.value;
	}
});

ipcRenderer.on("codex_desktop:system-theme-variant-updated", (_event, variant) => {
	const nextVariant = variant === "light" ? "light" : "dark";
	currentThemeVariant = nextVariant;
	if (typeof document !== "undefined" && document.documentElement) {
		document.documentElement.dataset.theme = nextVariant;
	}
	for (const cb of themeListeners) {
		try {
			cb(nextVariant);
		} catch {
			// ignore listener error
		}
	}
});

const ompDesktopBridge = {
	windowType: "electron",

	getBootstrapState: () => invoke("getBootstrapState", []),

	onEvent: (listener) => {
		if (typeof listener !== "function") {
			return () => {};
		}
		const handler = (_ipcEvent, eventPayload) => {
			try {
				listener(eventPayload);
			} catch (err) {
				console.error("[ompDesktop.onEvent] listener error:", err);
			}
		};
		ipcRenderer.on("omp-desktop:event", handler);
		return () => {
			ipcRenderer.removeListener("omp-desktop:event", handler);
		};
	},

	// Window controls
	windowControl: (action) => invoke("windowControl", [action]),
	setTheme: (theme) => invoke("setTheme", [theme]),
	saveUiState: (patch) => invoke("saveUiState", [patch]),
	pickDirectory: (defaultPath) => invoke("pickDirectory", [defaultPath]),

	// ACP Session & Turn Lifecycle
	createSession: (cwd, projectId) => invoke("createSession", [cwd, projectId]),
	loadSession: (sessionId, cwd) => invoke("loadSession", [sessionId, cwd]),
	forkSession: (sessionId, cwd) => invoke("forkSession", [sessionId, cwd]),
	deleteSession: (sessionId, options) => invoke("deleteSession", [sessionId, options]),
	renameSession: (sessionId, title) => invoke("renameSession", [sessionId, title]),
	pinSession: (sessionId, pinned) => invoke("pinSession", [sessionId, pinned]),
	searchSessions: (query, cwd) => invoke("searchSessions", [query, cwd]),

	// Prompt, Steer, Cancel, Mode, Model, Thinking, Approval
	sendPrompt: (params) => invoke("sendPrompt", [params]),
	cancelTurn: (sessionId) => invoke("cancelTurn", [sessionId]),
	setConfigOption: (params) => invoke("setConfigOption", [params]),
	setApprovalMode: (params) => invoke("setApprovalMode", [params]),
	setServiceTier: (params) => invoke("setServiceTier", [params]),
	setExtendedMode: (params) => invoke("setExtendedMode", [params]),
	setOverlay: (params) => invoke("setOverlay", [params]),

	// Approvals & Elicitations
	respondPermission: (params) => invoke("respondPermission", [params]),
	respondElicitation: (params) => invoke("respondElicitation", [params]),

	// Git / Diff / Worktree
	gitStatus: (cwd) => invoke("gitStatus", [cwd]),
	gitDiff: (params) => invoke("gitDiff", [params]),
	gitStage: (params) => invoke("gitStage", [params]),
	gitCommit: (params) => invoke("gitCommit", [params]),
	gitBranches: (params) => invoke("gitBranches", [params]),
	gitWorktrees: (params) => invoke("gitWorktrees", [params]),

	// Terminal PTY
	terminalCreate: (params) => invoke("terminalCreate", [params]),
	terminalWrite: (params) => invoke("terminalWrite", [params]),
	terminalResize: (params) => invoke("terminalResize", [params]),
	terminalKill: (params) => invoke("terminalKill", [params]),
	terminalList: () => invoke("terminalList", []),

	// Pages / Documents
	savePage: (page) => invoke("savePage", [page]),
	deletePage: (pageId) => invoke("deletePage", [pageId]),

	// Browser & Relays
	listRelays: () => invoke("listRelays", []),
	wakeRelayProfile: (emailOrPort) => invoke("wakeRelayProfile", [emailOrPort]),
	captureWebviewScreenshot: (rect) => invoke("captureWebviewScreenshot", [rect]),

	// ACP Extension Calls
	acpExt: (method, params) => invoke("acpExt", [method, params || {}]),
};

const electronBridge = {
	windowType: "electron",
	getPreloadStartedAtMs: () => preloadStartedAtMs,
	acknowledgeChunkedMessage: (transferId, sequence) => {
		ipcRenderer.send("codex_desktop:chunked-message-ack", transferId, sequence);
	},
	sendMessageFromView: async (msg) => {
		if (msg && msg.type === "shared-object-set" && msg.key) {
			sharedObjectCache[msg.key] = msg.value;
		}
		return ipcRenderer.invoke("codex_desktop:message-from-view", msg);
	},
	getPathForFile: (file) => {
		try {
			if (webUtils && typeof webUtils.getPathForFile === "function") {
				return webUtils.getPathForFile(file);
			}
			return file && typeof file.path === "string" ? file.path : null;
		} catch {
			return null;
		}
	},
	startFileDrag: (filePath) => {
		try {
			return ipcRenderer.sendSync("codex_desktop:start-file-drag", filePath);
		} catch {
			return false;
		}
	},
	startLinkDrag: (url) => {
		ipcRenderer.send("codex_desktop:start-link-drag", url);
	},
	connectGitWorker: (payload) => ipcRenderer.invoke("codex_desktop:connect-git-worker", payload),
	sendWorkerMessageFromView: (workerId, msg) =>
		ipcRenderer.invoke(`codex_desktop:worker:${workerId}:from-view`, msg),
	subscribeToWorkerMessages: (workerId, cb) => {
		const channel = `codex_desktop:worker:${workerId}:for-view`;
		const listener = (_event, msg) => cb(msg);
		ipcRenderer.on(channel, listener);
		return () => ipcRenderer.removeListener(channel, listener);
	},
	showContextMenu: (target, opts) => ipcRenderer.invoke("codex_desktop:show-context-menu", target, opts),
	getFastModeRolloutMetrics: (params) =>
		ipcRenderer.invoke("codex_desktop:get-fast-mode-rollout-metrics", params),
	getSharedObjectSnapshotValue: (key) => sharedObjectCache[key],
	getInitialSidebarBootstrap: () => {
		try {
			return ipcRenderer.sendSync("codex_desktop:get-initial-sidebar-bootstrap");
		} catch {
			return null;
		}
	},
	getSystemThemeVariant: () => currentThemeVariant,
	subscribeToSystemThemeVariant: (cb) => {
		if (typeof cb !== "function") return () => {};
		themeListeners.add(cb);
		return () => themeListeners.delete(cb);
	},
	triggerSentryTestError: async () => {},
	getSentryInitOptions: () => ({
		appVersion: "18.13.3",
		sessionId: appSessionId,
		buildFlavor: "prod",
	}),
	getDesktopUserAgent: () => `Codex Desktop/18.13.3 (${process.platform}; ${process.arch})`,
	getAppSessionId: () => appSessionId,
	getBuildFlavor: () => "prod",
	isDeviceCheckSupported: () => process.platform === "darwin" && process.arch === "arm64",
	isIntelMacBuild: () => process.platform === "darwin" && process.arch === "x64",
};

contextBridge.exposeInMainWorld("ompDesktop", ompDesktopBridge);
contextBridge.exposeInMainWorld("electronBridge", electronBridge);
contextBridge.exposeInMainWorld("codexWindowType", "electron");

require("./council-preload.cjs");
