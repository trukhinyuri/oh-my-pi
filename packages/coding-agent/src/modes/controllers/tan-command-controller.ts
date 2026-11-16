import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { logger, prompt, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import type { AsyncJob } from "../../async/job-manager";
import type { BackgroundRequestStatus } from "@oh-my-pi/pi-tui/chat/background-request";
import { createBackgroundTanDispatchBlock } from "@oh-my-pi/pi-tui/chat/background-tan-message";
import type { TranscriptBlock } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { type BackgroundRequestOptions, titleOfBackgroundRequest } from "../../multitask-mode/background-request";
import { cfgMultitaskMaxBackgroundRequests } from "../../multitask-mode/settings";
import backgroundTanDispatchPrompt from "../../prompts/system/background-tan-dispatch.md" with { type: "text" };
import tanContextSwitchPrompt from "../../prompts/system/tan-context-switch.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../../registry/agent-registry";
import * as sdk from "../../sdk";
import type { AgentSession } from "../../session/agent-session";
import { buildAsyncResultBatchMessage } from "../../session/async-job-delivery";
import { BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE } from "../../session/messages";
import { isHiddenUserCompanion } from "../../session/queued-messages";
import { SessionManager } from "../../session/session-manager";
import { createSubagentSettings, followMCPTools } from "../../task/executor";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../../tools/todo";
import type { InteractiveModeContext } from "../types";
import { type ConversationPosition, continuesConversation, conversationPosition } from "../utils/conversation-position";

import { cfgTaskEnableLsp } from "../../task/settings";

/** Details persisted on the dispatch message; `title` and `status` are the shared background-request contract. */
export interface BackgroundRequestDispatchDetails {
	jobId: string;
	title: string;
	status: BackgroundRequestStatus;
	/** The request as the background agent received it (a skill arrives expanded). */
	work: string;
	/** Forked session file, named `<agentId>.jsonl`; the Agent Hub reads its transcript. */
	sessionFile: string;
	agentId: string;
}

function extractAssistantText(message: AssistantMessage | undefined): string {
	if (!message) return "";
	return message.content
		.filter(content => content.type === "text")
		.map(content => content.text)
		.join("")
		.trim();
}

async function removeCloneSession(cloneFile: string): Promise<void> {
	await Promise.allSettled([
		fs.rm(cloneFile, { force: true }),
		fs.rm(cloneFile.slice(0, -6), { recursive: true, force: true }),
	]);
}

/** The dispatch message as it is sent to the session. */
interface DispatchNote {
	customType: string;
	content: string;
	display: boolean;
	attribution: "user";
	details: BackgroundRequestDispatchDetails;
}

export class TanCommandController {
	/** Dispatch notes painted for the user and not yet handed to the model. */
	#heldNotes: Array<{ jobId: string; note: DispatchNote; origin: ConversationPosition; card: TranscriptBlock }> = [];
	#turnEndWatch: (() => void) | undefined;

	constructor(private readonly ctx: InteractiveModeContext) {}

	/**
	 * Dispatch `work` as a background request: a clone of this session that runs it alongside the
	 * conversation. Resolves `false` when nothing was dispatched (the caller restores the draft).
	 */
	async start(work: string, images?: ImageContent[], options?: BackgroundRequestOptions): Promise<boolean> {
		const trimmedWork = work.trim();
		if (!trimmedWork) {
			this.ctx.showStatus("Usage: /bg <work> (same as /multitask fork <work>)");
			return false;
		}

		const session = this.ctx.session;

		const model = session.model;
		if (!model) {
			this.ctx.showError("No active model available for a background request.");
			return false;
		}

		const manager = session.asyncJobManager;
		if (!manager) {
			this.ctx.showError("Background jobs are disabled; enable async jobs to start a background request.");
			return false;
		}

		const parentFile = this.ctx.sessionManager.getSessionFile();
		if (!parentFile) {
			this.ctx.showError("A background request requires a persisted session.");
			return false;
		}

		// One name everywhere: job label, dispatch message, registry entry and result.
		const title = titleOfBackgroundRequest(options?.title?.trim() || trimmedWork);
		const requestOwnerId = session.getAgentId() ?? MAIN_AGENT_ID;
		const running = manager.getRunningJobs({ ownerId: requestOwnerId }).filter(job => job.request !== undefined);
		if (!options?.force) {
			const twin = running.find(job => job.request === trimmedWork);
			if (twin) {
				this.ctx.showError(
					`The same background request is still running as "${twin.label}" (${twin.id}); not started twice. To run a second copy: /bg --force <work>.`,
				);
				return false;
			}
		}
		const cap = Math.max(1, Math.floor(cfgMultitaskMaxBackgroundRequests.get(this.ctx.settings)));
		if (running.length >= cap) {
			this.ctx.showError(
				`Background request limit reached: ${running.length} of ${cap} running (${running.map(job => `"${job.label}"`).join(", ")}). Wait for one to finish or stop one in the Agent Hub; the limit is the setting multitask.maxBackgroundRequests.`,
			);
			return false;
		}
		// The conversation this request belongs to: its cancellation notice must not land in another one.
		const origin = conversationPosition(this.ctx.sessionManager);

		const parentSessionId = session.sessionId;
		// Explicit keys stay pinned; automatic candidates must remain model-gated
		// if the clone later switches models or falls back during authentication.
		const taskPromptCacheKey = this.ctx.sessionManager.getHeader()?.taskPromptCacheKey;
		const parentPromptCacheKey =
			session.agent.promptCacheKey ?? (taskPromptCacheKey === undefined ? parentSessionId : undefined);
		const thinkingLevel = session.configuredThinkingLevel();
		const systemPrompt = [...session.systemPrompt];
		// The copied prompt carries the parent's memory recall; the clone inherits it as delivered.
		const parentMnemopiSessionState = session.getMnemopiSessionState?.();
		const toolNames = session.getEnabledToolNames();
		const activeToolNames = session.getActiveToolNames();
		const mountedToolNames = session.getMountedXdevToolNames();
		const modelRegistry = session.modelRegistry;
		// Snapshot the parent's rebindable extensions and root policy at dispatch.
		// The child rebinds these (skipping discovery) so it re-registers the
		// parent's runtime providers on the shared model registry before the SDK's
		// syncExtensionSources prune runs — without this the child builds an empty
		// extension set and unregisters the parent's provider auth (no-key error).
		const parentPreparedExtensions = session.preparedExtensions;
		// Path-list fallback for the (rare) parent build path that produced no
		// prepared factories; the child rebinds from paths so it still re-registers
		// providers rather than pruning the shared registry from an empty set.
		const parentExtensionPaths = session.extensionPaths;
		const parentExtensionRoots = session.effectiveExtensionRoots;
		const ownerId = requestOwnerId;
		const mcpManager = this.ctx.mcpManager;
		const cwd = this.ctx.sessionManager.getCwd();
		const parentArtifactsDir = this.ctx.sessionManager.getArtifactsDir();
		// Snapshot the parent session's local:// mapping when dispatching. The
		// interactive SessionManager is mutable and may switch transcripts while
		// this background tan is still running. Use the session-manager id (not
		// `session.sessionId`, which can diverge after `/fresh` or a provider
		// session override) so the tan resolves the same local root the parent's
		// large-paste writes and `local://` reads use — notably the Windows
		// short-root fallback keys `%TEMP%/omp-local/<id>` off this id.
		const parentLocalSessionId = this.ctx.sessionManager.getSessionId();
		const localProtocolOptions = {
			getArtifactsDir: () => parentArtifactsDir,
			getSessionId: () => parentLocalSessionId,
		};
		// Nest the clone inside the parent's artifact directory (like a subagent
		// session) rather than as a top-level sibling, so it shares the parent's
		// artifacts in place — no copy needed.
		const sessionDir = parentFile.slice(0, -6);
		const settings = createSubagentSettings(this.ctx.settings);
		const enableLsp = cfgTaskEnableLsp.get(this.ctx.settings) !== false;
		const agentRegistry = AgentRegistry.global();
		const cloneId = `Tan-${Snowflake.next()}`;
		const cloneFile = path.join(sessionDir, `${cloneId}.jsonl`);
		const label = title;

		await this.ctx.sessionManager.ensureOnDisk();
		await this.ctx.sessionManager.flush();

		let jobId = "";
		try {
			const cloneManager = await SessionManager.forkFrom(parentFile, cwd, sessionDir, undefined, {
				copyArtifacts: false,
				suppressBreadcrumb: true,
				sessionFile: cloneFile,
				// A tan is a fresh agent forking the parent's transcript only for
				// context; its cost must reflect its own work, not the parent's
				// accumulated spend that session cost is otherwise derived from.
				resetInheritedCost: true,
				// The parent may be mid-turn: pair any tool call it left unresolved
				// with an unknown-outcome result (the parent may still be running it)
				// so the clone inherits a terminal transcript instead of rendering the
				// parent's in-flight call as its own pending work (issue #11118).
				repairInterruptedTail: true,
			});

			jobId = manager.register(
				"task",
				label,
				async ({ signal, jobId: runningJobId }) => {
					if (signal.aborted) throw new Error("Aborted before execution");
					// A kill from the Agent Hub aborts the clone's session, not this job's signal: without
					// this the job would settle as completed and the agent as parked.
					const killed = () => !signal.aborted && agentRegistry.get(cloneId)?.status === "aborted";
					// The registry entry carries the request's name and state for the status line and the Hub.
					const publish = (status: BackgroundRequestStatus, error?: string) =>
						agentRegistry.setBackgroundRequest?.(cloneId, {
							jobId: runningJobId,
							title,
							status,
							...(error ? { error } : {}),
						});

					let clone: AgentSession | undefined;
					// Mint proxies at clone time (not dispatch time) and subscribe first,
					// so the clone follows MCP reloads for its whole run. A fork of the owner
					// starts from the owner's view, so it renders the owner's exact tools.
					const mcpFollower = mcpManager
						? followMCPTools(mcpManager, { scope: cloneManager.getSessionId() })
						: undefined;
					try {
						try {
							const created = await sdk.createAgentSession({
								cwd,
								costGate: session.costGate,
								sessionManager: cloneManager,
								model,
								thinkingLevel,
								systemPrompt,
								toolNames,
								mountedToolNames,
								advertiseHeadlessAsk: activeToolNames.includes("ask"),
								providerSessionId: `${parentSessionId}:tan:${Snowflake.next()}`,
								providerPromptCacheKey: parentPromptCacheKey,
								taskPromptCacheKey,
								modelRegistry,
								authStorage: modelRegistry.authStorage,
								settings,
								hasUI: false,
								enableMCP: false,
								mcpTools: mcpFollower?.proxyTools(),
								mcpToolScope: mcpFollower?.scope,
								enableLsp,
								agentId: cloneId,
								agentDisplayName: title,
								parentTaskPrefix: cloneId,
								asyncJobManager: manager,
								parentAgentId: ownerId,
								agentRegistry,
								disableExtensionDiscovery: true,
								// `[]` is truthy and would make the child pick bindPreparedExtensions([])
								// over a populated path fallback, so collapse an empty list to undefined.
								preloadedPreparedExtensions: parentPreparedExtensions?.length
									? parentPreparedExtensions
									: undefined,
								preloadedExtensionPaths: parentExtensionPaths?.length ? [...parentExtensionPaths] : undefined,
								extensionRoots: () => parentExtensionRoots,
								localProtocolOptions,
								parentMnemopiSessionState,
							});
							clone = created.session;
							publish("running");
							await clone.setActiveToolPresentation(toolNames, mountedToolNames);
						} catch (error) {
							mcpFollower?.dispose();
							throw error;
						}
						mcpFollower?.bind(clone);
						clone.sessionManager?.appendSessionInit?.({
							systemPrompt: clone.systemPrompt ?? systemPrompt,
							task: trimmedWork,
							tools: clone.getEnabledToolNames(),
							mountedTools: clone.getMountedXdevToolNames(),
						});
						const abortClone = () => {
							void clone?.abort();
						};
						signal.addEventListener("abort", abortClone, { once: true });
						// The fork inherits the parent's todo list via session entries;
						// its reminders would drag the tan back onto the parent's task.
						// Clear runtime state and persist an empty edit so reloads agree.
						clone.setTodoPhases([]);
						cloneManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
						const injectContextSwitch = () => {
							clone?.agent.appendMessage({
								role: "developer",
								content: tanContextSwitchPrompt,
								attribution: "agent",
								timestamp: Date.now(),
							});
						};
						// The fork's request enters the transcript only once the initial
						// prompt dispatches (its first `agent_start`). Compaction that
						// fires before then is the pre-prompt pass on the inherited
						// context: the pending request has not been appended yet and the
						// dispatch adds it immediately after, so restoring it here would
						// send the assignment twice — re-inject only the notice above it.
						// Once the request is in history, restore the notice and request
						// together only when summarization actually dropped the request:
						// the notice must never claim a request that no longer follows it,
						// and a request the summarizer kept (a recent turn within
						// `compaction.keepRecentTokens`, or a prior re-injection still
						// live) must not be duplicated onto the tail, which would present
						// the same assignment again and risk restarting completed work.
						// The restore replays the request as the clone admitted it (normalized
						// images, hidden companions), matched by the text of the turn's first
						// user message: a prompt template may have expanded the `/tan` work.
						let requestDispatched = false;
						let requestText: string | undefined;
						let admittedRequest: AgentMessage[] | undefined;
						const isRequest = (message: AgentMessage) => {
							if (message.role !== "user") return false;
							const text = requestText ?? trimmedWork;
							const content = message.content;
							return typeof content === "string"
								? content === text
								: content.some(part => part.type === "text" && part.text === text);
						};
						const textRequest: AgentMessage = {
							role: "user",
							content: [{ type: "text", text: trimmedWork }],
							attribution: "user",
							timestamp: 0,
						};
						const unsubscribeCompaction = clone.subscribe(event => {
							if (event.type === "agent_start") {
								requestDispatched = true;
								return;
							}
							if (event.type === "message_end") {
								const message = event.message;
								if (!requestDispatched || requestText !== undefined || message.role !== "user") return;
								const content = message.content;
								requestText =
									typeof content === "string"
										? content
										: content.find((part): part is TextContent => part.type === "text")?.text;
								return;
							}
							const messages = clone?.agent.state.messages ?? [];
							if (event.type === "auto_compaction_start") {
								const end = messages.findLastIndex(isRequest);
								if (!requestDispatched || end === -1) return;
								let start = end;
								while (start > 0 && isHiddenUserCompanion(messages[start - 1]!)) start--;
								admittedRequest = messages.slice(start, end + 1);
								return;
							}
							if (event.type !== "auto_compaction_end" || !event.result || event.aborted) return;
							if (!requestDispatched) {
								injectContextSwitch();
								return;
							}
							if (messages.some(isRequest)) return;
							injectContextSwitch();
							for (const message of admittedRequest ?? [textRequest]) {
								clone?.agent.appendMessage({ ...message, timestamp: Date.now() });
							}
						});
						try {
							if (signal.aborted) {
								abortClone();
								throw new Error("Aborted before execution");
							}
							// Inject a context-switch developer message so the clone knows
							// it is a tangential fork — its parent owns the prior conversation;
							// this agent must focus exclusively on the user's request.
							injectContextSwitch();
							try {
								await clone.prompt(trimmedWork, { attribution: "user", images });
								await clone.waitForIdle();
								while (clone.hasPendingAsyncWork() && !killed()) {
									if (signal.aborted) throw new Error("Aborted while settling descendant work");
									await untilAborted(signal, clone.settleAsyncWork());
								}
							} catch (error) {
								if (!killed()) throw error;
							}
							const last = clone.getLastAssistantMessage();
							// Stopped by the user: the job ends cancelled, never completed.
							if (!signal.aborted && (killed() || last?.stopReason === "aborted")) manager.cancel(runningJobId);
							const cancelled = signal.aborted || manager.getJob(runningJobId)?.status === "cancelled";
							// A provider error ends the turn without rejecting prompt(): fail the job the
							// way a thrown error does, so neither the entry nor the result says completed.
							if (!cancelled && last?.stopReason === "error") {
								throw new Error(
									last.errorMessage?.trim() || "The model request failed without an error message",
								);
							}
							publish(cancelled ? "cancelled" : "completed");
							return extractAssistantText(last) || "(no output)";
						} finally {
							unsubscribeCompaction();
							signal.removeEventListener("abort", abortClone);
						}
					} catch (error) {
						// The job fails (or was cancelled) with this error: the entry says which.
						if (signal.aborted) publish("cancelled");
						else publish("failed", error instanceof Error ? error.message : String(error));
						throw error;
					} finally {
						// Keep the finished tan in the Agent Hub instead of unregistering it:
						// flip the ref to parked BEFORE dispose so the sdk dispose wrapper
						// skips its unregister, then null the disposed session so the hub
						// treats it as a transcript-only parked agent. An aborted tan is
						// terminal — let dispose unregister it.
						// The result is about to reach the parent: its dispatch note goes first.
						await this.flushDispatchNotes("result", runningJobId);
						const job = manager.getJob(runningJobId);
						if (job?.status === "cancelled") {
							// The job manager delivers no result for a cancelled job: tell the parent itself.
							void job.promise.then(() => this.#reportCancelled(job, origin));
						}
						if (clone) {
							if (signal.aborted) {
								agentRegistry.setStatus(cloneId, "aborted");
								await clone.dispose();
							} else {
								agentRegistry.setStatus(cloneId, "parked");
								await clone.dispose();
								agentRegistry.detachSession(cloneId);
							}
						}
					}
				},
				{ ownerId, agentId: cloneId, request: trimmedWork },
			);
		} catch (error) {
			if (cloneFile) await removeCloneSession(cloneFile);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return false;
		}

		const content = prompt.render(backgroundTanDispatchPrompt, { jobId, title, work: trimmedWork });
		const details: BackgroundRequestDispatchDetails = {
			jobId,
			title,
			status: "running",
			work: trimmedWork,
			sessionFile: cloneFile,
			agentId: cloneId,
		};
		const note: DispatchNote = {
			customType: BACKGROUND_TAN_DISPATCH_MESSAGE_TYPE,
			content,
			display: true,
			attribution: "user",
			details,
		};
		// The user sees the card at the moment of dispatch. Idle: the note is appended and
		// persisted at once. While the parent turn runs the card is painted for display only and
		// the note for the model is held: it travels with the next thing the parent reads anyway
		// (the user's next message, or this request's result), so the dispatch itself interrupts
		// no `wait` and costs no model request.
		const wasStreaming = session.isStreaming;
		try {
			if (wasStreaming) {
				this.#holdDispatchNote(jobId, note, origin);
			} else {
				await session.sendCustomMessage(note, { triggerTurn: false, deliverAs: "nextTurn" });
				this.ctx.rebuildChatFromMessages();
			}
		} catch (error) {
			// Registration already transferred ownership to the job manager.
			// Returning a rejection here would restore an executable duplicate in
			// the composer's draft, even though this child may already be running.
			this.ctx.showWarning(
				`Background request ${jobId} started, but its dispatch note could not be saved: ${error instanceof Error ? error.message : String(error)}. Track it in Agent Hub or /jobs; do not resubmit.`,
			);
		}
		this.ctx.showStatus(`Background request started: ${title} (${jobId})`);
		return true;
	}

	/** Paint the dispatch card now and keep its note for the model until something carries it. */
	#holdDispatchNote(jobId: string, note: DispatchNote, origin: ConversationPosition): void {
		const card = createBackgroundTanDispatchBlock({ role: "custom", ...note, timestamp: Date.now() });
		this.ctx.chatContainer.addChild(card);
		(this.ctx.liveDispatchCards ??= new Map()).set(jobId, card);
		this.#heldNotes.push({ jobId, note, origin, card });
		this.ctx.ui.requestRender();
		// The turn that was running ends without anyone having carried the note: add it to the
		// transcript then, without a model request.
		this.#turnEndWatch ??= this.ctx.session.subscribe(event => {
			if (event.type === "agent_end") void this.flushDispatchNotes("turn-end");
		});
		// The turn ended between the check and the hold: nothing else would flush it.
		if (!this.ctx.session.isStreaming) void this.flushDispatchNotes("turn-end");
	}

	/**
	 * Hand held dispatch notes to the model with `carrier`, the thing the parent is about to read:
	 * the user's next message (the note is queued ahead of it), a request's result (`jobId`
	 * limits the flush to that request), or nothing — the turn ended, so the note is appended
	 * to the transcript without a turn. Never starts a model request of its own.
	 */
	async flushDispatchNotes(carrier: "user-message" | "result" | "turn-end", jobId?: string): Promise<void> {
		const due = this.#heldNotes.filter(held => jobId === undefined || held.jobId === jobId);
		if (due.length === 0) return;
		this.#heldNotes = this.#heldNotes.filter(held => !due.includes(held));
		const session = this.ctx.session;
		for (const held of due) {
			// `/new` or a switch took the conversation this request was dispatched from.
			if (!continuesConversation(this.ctx.sessionManager, held.origin)) {
				this.ctx.liveDispatchCards?.delete(held.jobId);
				continue;
			}
			try {
				if (session.isStreaming && carrier !== "turn-end") {
					await session.sendCustomMessage(held.note, {
						triggerTurn: false,
						deliverAs: carrier === "user-message" ? "steer" : "aside",
					});
					continue;
				}
				// Idle (or the turn is ending): appended and persisted without a turn or a render
				// event, so the card painted at dispatch stays the only one.
				await session.sendCustomMessage(held.note, { triggerTurn: false, deliverAs: "nextTurn" });
				if (!session.isStreaming) this.ctx.liveDispatchCards?.delete(held.jobId);
			} catch (error) {
				logger.warn("Background request dispatch note was not saved", {
					jobId: held.jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** After the chat was rebuilt from messages: cards of notes still held are not in it yet. */
	repaintHeldDispatchCards(): void {
		for (const held of this.#heldNotes) {
			if (!this.ctx.chatContainer.children.includes(held.card)) this.ctx.chatContainer.addChild(held.card);
		}
	}

	/**
	 * A cancelled background request (stopped in the Agent Hub, or its job cancelled) reports
	 * `cancelled` to the conversation that dispatched it — as a result message with that status,
	 * not as a completion and not silently.
	 */
	async #reportCancelled(job: AsyncJob, origin: ConversationPosition): Promise<void> {
		const session = this.ctx.session;
		try {
			if (session.isSessionTransitioning) await session.waitForSessionTransition();
			// `/new`, a switch or quitting cancelled it with the conversation it belonged to.
			if (!continuesConversation(this.ctx.sessionManager, origin)) return;
			const message = buildAsyncResultBatchMessage([
				{
					jobId: job.id,
					result: job.resultText ?? job.errorText ?? "",
					job,
					durationMs: Math.max(0, (job.endTime ?? Date.now()) - job.startTime),
					epoch: 0,
				},
			]);
			if (!message) return;
			await session.sendCustomMessage(
				{
					customType: message.customType,
					content: message.content,
					display: true,
					attribution: "agent",
					details: message.details,
				},
				session.isStreaming ? { triggerTurn: false, deliverAs: "aside" } : { triggerTurn: false },
			);
			this.ctx.showStatus(`Background request cancelled: ${job.label} (${job.id})`);
		} catch (error) {
			logger.warn("Background request cancellation notice failed", {
				jobId: job.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
