import {
	deobfuscateAgentMessages,
	deobfuscateAssistantContent,
	deobfuscateCompactionSummary,
	type SecretRestoringSession,
} from "../secrets/message-transform";
import { AssistantStreamRestorer } from "../secrets/placeholder-stream";
import type { AgentSessionEvent } from "./agent-session-events";

/**
 * A session's events as one user-facing consumer shows them: redaction
 * placeholders in model-authored text replaced by their values.
 *
 * The session's event bus stays in the provider-authored form, because its
 * listeners are not all users: extensions, the task executor and the live
 * controller store what they read or hand it to another model. A consumer that
 * writes frames to a person — the print-mode JSON writer, the RPC output, the
 * ACP mapper, the terminal renderer — owns one of these and passes every event
 * through it on the way out. What it yields are copies; nothing is written
 * back.
 *
 * Streamed text is restored as it arrives (see `AssistantStreamRestorer`), so
 * the deltas a consumer receives add up to the restored reply. A session with
 * no obfuscator (secrets off, or a session mirrored from another thread)
 * passes through unchanged.
 */
export class UserFacingEvents {
	readonly #session: SecretRestoringSession;
	/** Restorer for the assistant message now streaming. */
	#stream: AssistantStreamRestorer | undefined;

	constructor(session: SecretRestoringSession) {
		this.#session = session;
	}

	/**
	 * Hand `event` to `sink` as the user should read it. Text a stream held
	 * back until its block or message ended is delivered first, as its own
	 * `message_update`, so `sink` may be called more than once.
	 */
	deliver(event: AgentSessionEvent, sink: (event: AgentSessionEvent) => void): void {
		const obfuscator = this.#session.obfuscator;
		if (!obfuscator?.hasSecrets()) {
			this.#stream = undefined;
			sink(event);
			return;
		}
		switch (event.type) {
			case "message_start": {
				if (event.message.role !== "assistant") break;
				this.#stream = new AssistantStreamRestorer(token => obfuscator.deobfuscate(token));
				const content = deobfuscateAssistantContent(obfuscator, event.message.content);
				if (content === event.message.content) break;
				sink({ ...event, message: { ...event.message, content } });
				return;
			}
			case "message_update": {
				const stream = this.#stream;
				if (event.message.role !== "assistant" || !stream) break;
				const streamEvent = event.assistantMessageEvent;
				if (streamEvent.type === "done" || streamEvent.type === "error") {
					for (const flushed of stream.finish(event.message)) sink({ ...event, ...flushed });
					const final = streamEvent.type === "done" ? streamEvent.message : streamEvent.error;
					const finalContent = deobfuscateAssistantContent(obfuscator, final.content);
					const content = deobfuscateAssistantContent(obfuscator, event.message.content);
					if (finalContent === final.content && content === event.message.content) break;
					const restoredFinal = { ...final, content: finalContent };
					sink({
						...event,
						message: { ...event.message, content },
						assistantMessageEvent:
							streamEvent.type === "done"
								? { ...streamEvent, message: restoredFinal }
								: { ...streamEvent, error: restoredFinal },
					});
					return;
				}
				const restored = stream.apply(streamEvent, event.message);
				if (!restored) break;
				if (restored.flushed) sink({ ...event, ...restored.flushed });
				sink({ ...event, message: restored.message, assistantMessageEvent: restored.assistantMessageEvent });
				return;
			}
			case "message_end": {
				if (event.message.role !== "assistant") break;
				const content = deobfuscateAssistantContent(obfuscator, event.message.content);
				const message = content === event.message.content ? event.message : { ...event.message, content };
				const stream = this.#stream;
				this.#stream = undefined;
				if (stream) {
					for (const flushed of stream.finish(message)) sink({ type: "message_update", ...flushed });
				}
				if (message === event.message) break;
				sink({ ...event, message });
				return;
			}
			case "turn_end": {
				if (event.message.role !== "assistant") break;
				const content = deobfuscateAssistantContent(obfuscator, event.message.content);
				if (content === event.message.content) break;
				sink({ ...event, message: { ...event.message, content } });
				return;
			}
			case "agent_end": {
				const messages = deobfuscateAgentMessages(obfuscator, event.messages);
				if (messages === event.messages) break;
				sink({ ...event, messages });
				return;
			}
			case "auto_compaction_end":
			case "manual_compaction_end": {
				if (!event.result) break;
				const result = deobfuscateCompactionSummary(obfuscator, event.result);
				if (result === event.result) break;
				sink({ ...event, result });
				return;
			}
		}
		sink(event);
	}
}
