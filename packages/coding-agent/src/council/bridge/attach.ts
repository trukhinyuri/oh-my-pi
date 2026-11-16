/**
 * Attach the A11 session bridge to a live interactive session. Called once from
 * interactive-mode startup when `council.bridge.enabled` is on.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { defaultCouncilPaths } from "../daemon/paths";
import { type BridgeTranscriptEntry, SessionBridgeServer } from "./session-bridge";

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			"type" in part &&
			part.type === "text" &&
			"text" in part &&
			typeof part.text === "string"
		) {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

export function sessionTranscript(
	messages: ReadonlyArray<{ role?: string; content?: unknown; timestamp?: number }>,
	limit: number,
	redact?: (text: string) => string,
): BridgeTranscriptEntry[] {
	const out: BridgeTranscriptEntry[] = [];
	for (const m of messages) {
		const role =
			m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : m.role === "toolResult" ? "tool" : null;
		if (!role) continue;
		// The transcript leaves the session for another party: it passes the
		// session's secret boundary whole, before it is cut to length.
		const whole = textOf(m.content).trim();
		const text = whole && redact ? redact(whole) : whole;
		if (!text) continue;
		out.push({ at: new Date(m.timestamp ?? Date.now()).toISOString(), role, text: text.slice(0, 8_000) });
	}
	return out.slice(-limit);
}

/** Start the bridge; failures only log (the session must never fail to start because of council). */
export function startCouncilSessionBridge(session: AgentSession): SessionBridgeServer | null {
	try {
		const harness = process.env.OMP_PROFILE === "local" ? "omp-local" : "omp";
		const server = new SessionBridgeServer(
			{
				sessionId: session.sessionId,
				cwd: process.cwd(),
				harness,
				title: () => session.sessionManager.getSessionName() ?? session.sessionId,
				transcript: limit =>
					sessionTranscript(
						session.messages as Array<{ role?: string; content?: unknown; timestamp?: number }>,
						limit,
						text => session.redactForModel?.(text) ?? text,
					),
				post: async (text, from) => {
					const labelled = `[council · ${from}] ${text}`;
					await session.sendUserMessage(
						labelled,
						session.isStreaming ? { deliverAs: "followUp", attribution: "agent" } : { attribution: "agent" },
					);
				},
				onDispose: cb => {
					process.once("exit", cb);
				},
			},
			defaultCouncilPaths().runtimeDir,
		);
		server.start();
		return server;
	} catch (error) {
		logger.debug("council: session bridge not started", { error: String(error) });
		return null;
	}
}
