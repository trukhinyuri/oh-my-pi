import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/codex-theme.css";
import { App } from "./App";
import { CouncilSection } from "./council/CouncilSection";
import type { OmpDesktopBridge } from "./types";

function ensureBrowserFallbackBridge(): void {
	if (typeof window === "undefined" || window.ompDesktop) return;

	const listeners = new Set<(event: { type: string; payload: unknown }) => void>();

	const invokeHttp = async <T = unknown,>(method: string, args?: unknown): Promise<T> => {
		const res = await fetch("/api/invoke", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ method, args }),
		});
		if (!res.ok) {
			throw new Error(`HTTP bridge error (${res.status}) on ${method}`);
		}
		const data = (await res.json()) as { result: T };
		return data.result;
	};

	try {
		const es = new EventSource("/api/events");
		es.onmessage = evt => {
			try {
				const parsed = JSON.parse(evt.data) as {
					type: string;
					payload: unknown;
				};
				for (const listener of listeners) {
					listener(parsed);
				}
			} catch {
				// Ignore malformed event
			}
		};
	} catch {
		// SSE optional when static
	}

	const fallbackBridge: OmpDesktopBridge = {
		windowType: "electron",
		getBootstrapState: () => invokeHttp("getBootstrapState"),
		onEvent: listener => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		windowControl: action => invokeHttp("windowControl", { action }),
		setTheme: theme => invokeHttp("setTheme", { theme }),
		saveUiState: patch => invokeHttp("saveUiState", patch),
		pickDirectory: defaultPath => invokeHttp("pickDirectory", { defaultPath }),
		manageProject: params => invokeHttp("manageProject", params),
		createSession: (cwd, projectId) => invokeHttp("createSession", { cwd, projectId }),
		loadSession: (sessionId, cwd) => invokeHttp("loadSession", { sessionId, cwd }),
		forkSession: (sessionId, cwd) => invokeHttp("forkSession", { sessionId, cwd }),
		deleteSession: (sessionId, options) => invokeHttp("deleteSession", { sessionId, options }),
		renameSession: (sessionId, title) => invokeHttp("renameSession", { sessionId, title }),
		pinSession: (sessionId, pinned) => invokeHttp("pinSession", { sessionId, pinned }),
		searchSessions: (query, cwd) => invokeHttp("searchSessions", { query, cwd }),
		sendPrompt: params => invokeHttp("sendPrompt", params),
		cancelTurn: sessionId => invokeHttp("cancelTurn", { sessionId }),
		setConfigOption: params => invokeHttp("setConfigOption", params),
		setApprovalMode: params => invokeHttp("setApprovalMode", params),
		setServiceTier: params => invokeHttp("setServiceTier", params),
		setExtendedMode: params => invokeHttp("setExtendedMode", params),
		setOverlay: params => invokeHttp("setOverlay", params),
		respondPermission: params => invokeHttp("respondPermission", params),
		respondElicitation: params => invokeHttp("respondElicitation", params),
		gitStatus: cwd => invokeHttp("gitStatus", { cwd }),
		gitDiff: params => invokeHttp("gitDiff", params),
		gitStage: params => invokeHttp("gitStage", params),
		gitCommit: params => invokeHttp("gitCommit", params),
		gitBranches: params => invokeHttp("gitBranches", params),
		gitWorktrees: params => invokeHttp("gitWorktrees", params),
		terminalCreate: params => invokeHttp("terminalCreate", params),
		terminalWrite: params => invokeHttp("terminalWrite", params),
		terminalResize: params => invokeHttp("terminalResize", params),
		terminalKill: params => invokeHttp("terminalKill", params),
		terminalList: () => invokeHttp("terminalList"),
		savePage: page => invokeHttp("savePage", { page }),
		deletePage: pageId => invokeHttp("deletePage", { pageId }),
		listRelays: () => invokeHttp("listRelays"),
		wakeRelayProfile: emailOrPort => invokeHttp("wakeRelayProfile", { emailOrPort }),
		captureWebviewScreenshot: rect => invokeHttp("captureWebviewScreenshot", { rect }),
		acpExt: (method, params) => invokeHttp("acpExt", { method, params }),
	};

	window.ompDesktop = fallbackBridge;
}

ensureBrowserFallbackBridge();

const rootElement = document.getElementById("root");
if (rootElement) {
	const root = createRoot(rootElement);
	root.render(
		<React.StrictMode>
			{window.ompCouncilHost?.role === "pip" ? <CouncilSection style={{ position: "fixed", inset: 0 }} /> : <App />}
		</React.StrictMode>,
	);
}
