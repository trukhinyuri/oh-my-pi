# Multitask

Multitask turns the session into a coordinator: it splits substantial work across background subagents, keeps answering you while they run, and reports each result as it arrives. It is on by default in every new session (`multitask.defaultOnStartup`). Toggle it with `/multitask on|off` or the Multitask key (Alt+Shift+M); the status line shows it together with any other mode. `/multitask status` says what Enter does right now, lists the running background requests with their states, the limit and the keys; `/multitask help` lists the controls.

## One conversation

Everything you type into the main composer goes to the session you are talking to — also while it is working. A correction, "continue", an answer, an approval, a skill command, an image or a keyword-only message never starts a separate session on its own.

- **Enter while a turn runs** queues the message for this session. It is read at the next action boundary. Nothing that is running or queued is cancelled or skipped; a turn that is only waiting (`wait`) reads it at once.
- **A long foreground command steps aside.** When your message arrives while a plain shell command or an eval cell runs in the foreground, that call moves to the background: it keeps running as a named job, the call returns at once, your message is read, and the command's result is delivered later, exactly once (`async.backgroundOnUserMessage`, on by default). Not moved: pty commands, commands running in the client's terminal, a synchronous task fan-out, MCP and browser tools — for these the message waits for the call to end, and nothing is killed. With `interruptMode: "wait"` nothing is moved either.
- **Queue for later** with the follow-up key (Ctrl+Q / Ctrl+Enter), `/queue <message>` or the `=>` shorthand: the message is delivered after the turn yields.
- **Take a message back.** A queued message the model has not read yet returns to the editor with the dequeue key (Alt+Up or Shift+Up); the key is shown next to the queued messages. After the model has read it, send a follow-up — it reaches the same session.
- **Answer a question by typing.** While an `ask` dialog is open, a message submitted from the composer is the answer to that dialog. Tool-approval dialogs keep their explicit keys; text typed during one is a message to the main session.
- `/multitask <prompt>` behaves like Enter. `/multitask steer <message>` always sends to this session.

## Background requests

A background request is separate work that runs beside the conversation: a separate agent starts from a copy of the conversation and handles only that request. Starting one is always an explicit act:

| How | Notes |
|---|---|
| Alt+Enter (`app.multitask.background`, rebindable) | Starts the draft as a background request. Where no request can start (Multitask off, Plan, an empty draft, a focused subagent's composer) the key inserts a new line as before. |
| `/bg <work>` | `/tan <work>` is the earlier spelling and still works. |
| `/multitask fork <work>` | Without `<work>` it asks what the request should do and starts nothing if you give no answer. |

What you see:

- **One name.** The request is named by its first line (at most 60 characters; for a skill, the command as you typed it). The same name is used in the dispatch line, the status line, the Agent Hub, `/jobs` and the result.
- **Acknowledged at dispatch.** A dispatch line is added to the transcript when the request starts: immediately when the session is idle, and at the running turn's next step boundary otherwise (the status bar confirms at once in both cases). It no longer waits for your next prompt.
- **An honest result.** When the request ends, a result message says how: completed, failed (with the error) or cancelled. A request stopped from the Agent Hub is cancelled, not completed. The main session is told the same and reports it to you in one line.
- **A limit.** At most `multitask.maxBackgroundRequests` (default 8) run at once in a session. A request over the limit, or one identical to a request that is still running, is refused with a message and your draft is restored. To run a second copy on purpose: `/bg --force <work>` or `/multitask fork --force <work>`.
- **Safe endings.** `/new`, `/clear`, switching or forking the session in place, and quitting while background requests run ask for confirmation and name them. Choosing No keeps the session and the requests.

Agent Hub opens each request's transcript and can steer or stop it. Skills are loaded from the submitting session and travel with the request; images travel too, including image-only input. A failed or refused dispatch returns the text and attachments to the composer; text or images added while the dispatch was pending are kept next to it.

### The earlier Enter behaviour

Set `multitask.enterWhileBusy` to `"background"` to make plain Enter during a running turn start a background request, as it did before (a turn that is only waiting still receives the message). `/multitask steer`, `/queue` and the follow-up key then remain the ways to reach the running session. The default is `"steer"`.

## What does not change

Turning Multitask off leaves Enter as it is: it reaches the running session. Idle Enter starts a normal turn. Built-in commands, side questions, shell and Python input and extension commands keep their local meaning. A focused subagent's composer talks to that subagent. Input queued during compaction keeps its destination.

## Plan and suspended modes

Plan (including paused Plan) never starts a background request: Enter stays in planning, and the explicit background key and commands are refused. Keep planning, then approve **Build in Parallel** to execute. Vibe suspends Multitask; a suspended overlay starts no background requests. Enabling the overlay does not replace the existing mode composition or tool/approval gates.

A restored paused Plan is labelled `Plan (paused)`, not advertised as active read-only planning. Its normal tools remain available; explicitly selecting Plan resumes the write gate. Background requests remain unavailable while that saved Plan owns the conversation.

## Desktop client

The desktop client follows the same rule; its keys and buttons are described in [multitask-desktop.md](multitask-desktop.md). Reading stored tool-output captures over ACP is described in [artifact-read.md](artifact-read.md).

## ACP negotiation

Clients must negotiate the top-level `initialize._meta.omp` object instead of inferring these extensions from the agent name, version or standard fork capability. Protocol version 1 advertises `independentFork`, `preparedQueueTransfer`, `followUpQueue`, `promptErrorMeta` and `typedToolOutputMeta` as booleans; clients separately check the optional `artifactRead` flag before reading stored captures and `artifactRef` before relying on per-card capture references. Missing or unsupported metadata is not a positive capability signal. These flags describe implemented interfaces, not permission to bypass mode or approval checks.

Prepared queue claims are connection-local: source and child must be loaded in the same ACP process. A client that uses a separate process per independent task may fork, close the still-idle child on the originating connection, then load its durable journal on the child connection. Do not load the same writable child in two processes.

An existing frontend store may own **unprepared** inputs and attachments before engine admission. It must not also dispatch a copy after the engine has acknowledged ownership. Treat ambiguous admission or interrupted execution as unknown, not as permission to replay. Live queues, approvals and active turns are not restored merely by loading a journal.

## Start Multitasking from the desktop queue

The desktop can move an acknowledged follow-up to a separate fork without delivering it twice. Server-only queue claims retain the exact prepared user message, images and hidden companions. They never select agent-attributed handoffs. Dispatch uses the child's existing ACP turn lifecycle, permissions, cancellation and completion updates; it does not replay slash commands or input preprocessing.

Internal ACP GUI methods are `_omp/queue/take` (`sessionId`, exact `text`, caller-generated `transferId`), `_omp/queue/dispatch` (`sessionId`, `token`, `childSessionId`), and `_omp/queue/restore` (`sessionId`, `token` or `transferId`). The token equals the caller's transfer identity and is bound to that source conversation and exact request. Repeating a take with the same identity recovers its claim after a lost acknowledgement; reusing it for different text is rejected. Restore also accepts an identity whose take acknowledgement never arrived: it fences a delayed take from removing future input. Duplicate dispatches await the same admission result.

A request already claimed by parent preparation is busy and cannot transfer: already-run hook effects are never undone or repeated in a child. A rejected pre-start dispatch restores the original objects in queue order without cancelling another batch's preparation. Once the child starts, a timeout or repeated restore cannot put its work back on the parent queue. These methods reject Plan and inactive/suspended Multitask sources; prepared message content is never accepted from the client. Preserved normalized images are passed to child start hooks without repeating image preprocessing.

Dispatch acknowledges only the child's real admission, then `_omp/queue/completed` reports its final `stopReason` or error under the child's session ID. Fatal provider errors are explicit: ordinary prompt responses carry `_meta.ompError` and `_meta.ompStopReason: "error"`; transferred completion notifications carry `error` and `fatal: true`. An ACP `end_turn` alone is not proof of success.

The parent turn is never restarted or cancelled. Independent desktop forks use `session/fork` with `_meta.ompIndependent: true`, including when the source is idle. Their repaired snapshots pair pending parent tool calls with explicit unknown-outcome results and remove the parent's Goal slot durably, so reopening cannot restore its autonomous Goal. Live permission and Loop controllers are fresh runtime state, not copied from the parent. Ordinary explicit idle session forks retain their existing semantics. ACP Default/Plan and the Multitask/Psi overlays are written to that same session mode set, including its composed-tool baseline, before the client is acknowledged, and a reopened session restores them before it reports config or accepts a prompt. An explicit off stays off. A saved Plan whose feature is now disabled stays read-only and is not rewritten to Default; a persisted Goal is not executed. Either blocks a prompt until the operator explicitly chooses Default or Plan, which is the only path that clears an incompatible Goal slot. Vibe is not restored as the default mode.
