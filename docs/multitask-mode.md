# Multitask

Enable with `/multitask on` or the Multitask keyboard toggle. The status line shows the active overlay; `/multitask status` explains the current Enter behavior and `/multitask help` lists the controls.

## ACP negotiation

Clients must negotiate the top-level `initialize._meta.omp` object instead of inferring these extensions from the agent name, version or standard fork capability. Protocol version 1 advertises `independentFork`, `preparedQueueTransfer`, `followUpQueue`, `promptErrorMeta` and `typedToolOutputMeta` as booleans; clients separately check the optional `artifactRead` flag before reading stored captures and `artifactRef` before relying on per-card capture references. Missing or unsupported metadata is not a positive capability signal. These flags describe implemented interfaces, not permission to bypass mode or approval checks.

Prepared queue claims are connection-local: source and child must be loaded in the same ACP process. A client that uses a separate process per independent task may fork, close the still-idle child on the originating connection, then load its durable journal on the child connection. Do not load the same writable child in two processes.

An existing frontend store may own **unprepared** inputs and attachments before engine admission. It must not also dispatch a copy after the engine has acknowledged ownership. Treat ambiguous admission or interrupted execution as unknown, not as permission to replay. Live queues, approvals and active turns are not restored merely by loading a journal.


## Send another request while working

In the main TUI, normal Enter while a turn is running starts a separate background request when Multitask is active. It uses the existing `/tan` session-fork lifecycle: the parent keeps running, the child inherits its conversation context and existing tools/approval policies, and the composer remains available. The new request is not added to the parent's steering queue.

A parent that is only waiting is not busy: when every unfinished call of its current tool batch is an interruptible wait (for example `wait`), Enter steers the parent instead. The wait returns `interrupted: true` and the parent reads the message at once rather than a child answering in its place. A batch that still has other work — a running or not-yet-started call that steering cannot cut short — keeps forking.

- `/multitask steer <message>` explicitly amends the parent turn.
- `/queue <message>`, queue shorthand (`=>` / `->`), and the configured follow-up key queue work for a later yield instead of creating a child.
- `/multitask fork <work>` forks explicitly.
- Agent Hub opens each task's transcript and supports direct steering or stopping that task. Existing cards and the pinned agent list continue to show real task activity.

Built-in commands, side questions, shell/Python input and extension commands keep their local meaning. Skills are loaded using the submitting session's skill registry and their contents travel with the independent request. Images travel with the request, including image-only input. A failed or refused dispatch returns the text and attachments to the composer; text or images added while dispatch was pending are retained alongside it.

Image-only Enter expands the editor's attachment chip into its wire marker (for example, `[Image #1]`) without requiring prose. Deleting that last chip and pressing Enter does not revive stale bytes retained in the editor's pending-image buffer.

Turning Multitask off keeps ordinary Enter steering unchanged. Idle Enter still starts a normal parent turn. A focused subagent's composer still talks to that subagent. Approval replies and input queued during compaction keep their existing destinations.

## Plan and suspended modes

Plan (including paused Plan) never turns Enter into a mutating background request. Keep planning, then approve **Build in Parallel** to execute. Vibe suspends Multitask; suspended overlays do not change Enter routing. Enabling the overlay does not replace the existing mode composition or tool/approval gates.

A restored paused Plan is labelled `Plan (paused)`, not advertised as active read-only planning. Its normal tools remain available; explicitly selecting Plan resumes the write gate. Independent Multitask forks remain unavailable while that saved Plan owns the conversation.

## Start Multitasking from the desktop queue

The desktop can move an acknowledged follow-up to a separate fork without delivering it twice. Server-only queue claims retain the exact prepared user message, images and hidden companions. They never select agent-attributed handoffs. Dispatch uses the child's existing ACP turn lifecycle, permissions, cancellation and completion updates; it does not replay slash commands or input preprocessing.

Internal ACP GUI methods are `_omp/queue/take` (`sessionId`, exact `text`, caller-generated `transferId`), `_omp/queue/dispatch` (`sessionId`, `token`, `childSessionId`), and `_omp/queue/restore` (`sessionId`, `token` or `transferId`). The token equals the caller's transfer identity and is bound to that source conversation and exact request. Repeating a take with the same identity recovers its claim after a lost acknowledgement; reusing it for different text is rejected. Restore also accepts an identity whose take acknowledgement never arrived: it fences a delayed take from removing future input. Duplicate dispatches await the same admission result.

A request already claimed by parent preparation is busy and cannot transfer: already-run hook effects are never undone or repeated in a child. A rejected pre-start dispatch restores the original objects in queue order without cancelling another batch's preparation. Once the child starts, a timeout or repeated restore cannot put its work back on the parent queue. These methods reject Plan and inactive/suspended Multitask sources; prepared message content is never accepted from the client. Preserved normalized images are passed to child start hooks without repeating image preprocessing.

Dispatch acknowledges only the child's real admission, then `_omp/queue/completed` reports its final `stopReason` or error under the child's session ID. Fatal provider errors are explicit: ordinary prompt responses carry `_meta.ompError` and `_meta.ompStopReason: "error"`; transferred completion notifications carry `error` and `fatal: true`. An ACP `end_turn` alone is not proof of success.

The parent turn is never restarted or cancelled. Independent desktop forks use `session/fork` with `_meta.ompIndependent: true`, including when the source is idle. Their repaired snapshots pair pending parent tool calls with explicit unknown-outcome results and remove the parent's Goal slot durably, so reopening cannot restore its autonomous Goal. Live permission and Loop controllers are fresh runtime state, not copied from the parent. Ordinary explicit idle session forks retain their existing semantics. ACP Default/Plan and the Multitask/Psi overlays are written to that same session mode set, including its composed-tool baseline, before the client is acknowledged, and a reopened session restores them before it reports config or accepts a prompt. An explicit off stays off. A saved Plan whose feature is now disabled stays read-only and is not rewritten to Default; a persisted Goal is not executed. Either blocks a prompt until the operator explicitly chooses Default or Plan, which is the only path that clears an incompatible Goal slot. Vibe is not restored as the default mode.

## Artifact read

`_omp/artifacts/read` pages stored bytes for one explicitly loaded session. Require `initialize._meta.omp.artifactRead === true`. Parameters are `sessionId`, numeric `artifactId`, optional `offset`, `maxBytes` (default 32768, maximum 1048576), `ifVersion` and `ifOwnerSessionId`. Paths, URLs, omitted owners, symlinks and non-regular files are refused. The file is resolved only through that session's canonical `SessionManager.getArtifactPath`; it never scans other sessions. Ownership is resolved separately from the allocator (`getArtifactOwnerSessionId`) and is never filled in with the loaded session.

The response is `{sessionId, ownerSessionId, artifactId, encoding:"base64", data, offset, nextOffset, totalBytes, eof, version}`. `ownerSessionId` is the canonical allocator owner of that capture, or `null` when it cannot be attributed. Decode and assemble the byte pages before interpreting UTF-8, or use a streaming `TextDecoder`, so BOM, CRLF, ANSI and split multibyte sequences remain intact. Carry the returned `version` as `ifVersion` on subsequent pages; a changed file or session fails instead of returning a mixed capture. `eof` means the end of the current stored file, not that a streaming job or its source is complete. No private path is returned.

The bytes are the stored capture, not a promise of exhaustive source coverage. Keep `sourceCoverage`, `artifactElidedBytes` and capture failures visible; reading a sampled file to EOF does not turn it into a full source. Only enable open/copy when the originating session and managed artifact ID are known.

For exact text copies that retain an initial UTF-8 BOM, construct the streaming decoder with `{ignoreBOM:true}`. The transport itself never decodes or removes stored bytes.

Protocol handles can survive a durable conversation switch, so a handle is never an owner. For a tool card, pin `ifOwnerSessionId` to the `ownerSessionId` of the card's `artifactRef` (below). The reader compares it with the allocator's owner of that id in the loaded namespace: a different owner fails with `Artifact owner session conflict.`, an unknown owner with `Artifact ownership cannot be established for this session.`, both before any capture byte is read. An unpinned read inspects whatever the loaded session stores under that id; its `ownerSessionId` (possibly `null`) is not evidence that an old card belongs to it.

This changes the earlier contract of the same `artifactRead` flag: `ownerSessionId` used to echo the loaded session and is now the allocator's owner or `null`. Clients must accept `null`, must not pin the loaded session id or the protocol handle, and must expect a pin that once matched the loaded session to fail for legacy, fork-copied or merged captures.

### Capture owner

The owner is the session whose artifact namespace issued the id. A subagent that adopted its parent's artifact manager allocates under the parent's id, not its own journal id. Before its first id, the allocator writes `<artifacts dir>/.artifact-owner.json` (`{version:1, ownerSessionId, ownedFrom}`) and never issues an id below `ownedFrom`; ids at or above it keep that owner after a restart. Everything already in the directory stays unattributed (`null`): captures a fork copied from its source, a seance source's reserved ids, and captures written before this record existed. A session that moves into a bucket keeps its record unchanged only when every id there arrived with it; otherwise (a stale writer's capture, a legacy file, an id left behind, or the bucket's own record) the record is rebased past the highest id on either side, so those ids stay unattributed and are never reissued. The record attributes a namespace, not a tool call.

### Capture references

When `initialize._meta.omp.artifactRef === true`, a live terminal `tool_call_update` names its stored capture in `update._meta.omp.artifactRef = {artifactId, ownerSessionId}`. It is present only when the result's metadata reports that id (`truncation.artifactId`, else the column-recovery artifact, with no `artifactError`) and the allocator issued it during that same tool invocation with a known owner. Invocations are told apart by identity, not by `toolCallId`: a call id reused across turns or by a concurrent call, a result that only names another invocation's capture, a copied or reused result object, and owner fields supplied by the model or an MCP server never yield a reference to another invocation's capture. One numeric id issued in one invocation by two allocators (for example a subagent's adopted manager and its parent's relocated successor) is ambiguous and yields none. `notification._meta` is unchanged.

References are live-only. Progress updates and replayed history (`session/load`) carry none, because persisted results have no allocator record. A client may persist a reference it observed live and pin later reads with it; it must not infer the owner of a replayed card from the current conversation or protocol handle.
