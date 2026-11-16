import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";

// Isolated test transport. No Electron, relay, provider or external send is involved.
window.ompDesktop = {
	getBootstrapState: async () => ({ connected: true, activeSessionId: "test-session", activeCwd: "/test" }),
	onEvent: () => () => {},
	gitStatus: async () => null,
	terminalList: async () => [],
	acpExt: async (method: string, params: unknown) => {
		const response = await fetch("/rpc", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ method, params }),
		});
		const value = await response.json();
		if (!response.ok) throw new Error(value.error);
		return value;
	},
} as unknown as NonNullable<typeof window.ompDesktop>;

createRoot(document.getElementById("root")!).render(<App />);
