"use strict";

// Council renderer bridge (loaded from preload.cjs). Exposes a fixed set of council channels; the main process
// re-validates every caller (council-main.mjs) and owns all connection details, tokens and presence proofs.

const { contextBridge, ipcRenderer } = require("electron");

const roleArg = process.argv.find(arg => arg.startsWith("--omp-council-role="));
const role = roleArg === "--omp-council-role=pip" ? "pip" : "main";

const INVOKE_CHANNELS = new Set([
	"bootstrap",
	"call",
	"presence",
	"presence-with-dialog",
	"retry",
	"resync",
	"set-install",
	"pick-files",
	"save-voice-note",
	"open-path",
	"pip",
	"perf-mark",
	"clear-cache",
	"avatar-catalog",
	"avatar-download",
	"take-open-request",
]);
const EVENT_CHANNELS = new Set([
	"event",
	"connection",
	"outbox-ack",
	"polkit",
	"theme",
	"pip-state",
	"open-call",
	"avatar-progress",
	"open-section",
]);

/** Resolves the raw `{ ok, result | error }` envelope: Error subclasses lose their fields across contextBridge. */
function invoke(channel, payload) {
	if (!INVOKE_CHANNELS.has(channel)) {
		return Promise.resolve({
			ok: false,
			error: { code: "bad_channel", message: `council: unknown channel ${channel}` },
		});
	}
	return ipcRenderer.invoke(`omp-council:${channel}`, payload ?? {});
}

function on(channel, listener) {
	if (!EVENT_CHANNELS.has(channel) || typeof listener !== "function") return () => {};
	const handler = (_event, payload) => {
		try {
			listener(payload);
		} catch (err) {
			console.error("[ompCouncilHost] listener error:", err);
		}
	};
	ipcRenderer.on(`omp-council:${channel}`, handler);
	return () => ipcRenderer.removeListener(`omp-council:${channel}`, handler);
}

contextBridge.exposeInMainWorld("ompCouncilHost", Object.freeze({ role, invoke, on }));
