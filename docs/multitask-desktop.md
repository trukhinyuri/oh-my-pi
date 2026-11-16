# Multitask in the desktop client

The desktop client (`packages/desktop`) follows one rule: **what you type while omp is working goes to the session you are looking at.** A separate background request is always an explicit act. The agent side of the protocol is described in [multitask-mode.md](multitask-mode.md).

## Keys

| Key | Idle | While a turn runs |
|---|---|---|
| Enter (also Ctrl/Cmd+Enter) | starts a turn in this session | sent to this session's running turn |
| Alt+Enter | starts a turn in this session | sent to this session's running turn |
| Ctrl/Cmd+Alt+Enter | background request | background request |
| Ctrl/Cmd+Shift+Enter | newline | queued for after the running turn |
| Shift+Enter | newline | newline |
| Esc | — | stops the turn |

The Multitask overlay does not change this table. The hint above the composer is generated from the same table, so it names the keys that are really handled.

Other explicit ways to start background work:

- **Start Multitasking** on a queued follow-up moves that exact queued request into a background request.
- **Build in Parallel** on a plan card answers the plan approval; the agent then leaves Plan and arms Multitask itself. The client sends no mode change of its own.

Plan stays read-only: Enter still reaches the session, and every background request is refused with a message until the plan is approved.

### Restoring the earlier Enter behaviour

Settings → General → *Enter while omp is working (Multitask on)* → **Start a background request**. With this preference, plain Enter during a running turn starts a background request when Multitask is on (never in Plan); Alt+Enter then sends to the running session. The preference is stored with the desktop client's own state (`multitaskEnterWhileBusy`), not in the agent configuration.

## What you see

A background request appears in the thread that started it at once, before the child session exists. It carries the first line of the request as its name (the child session has the same name) and one state:

`Starting…` → `Running` → `Completed` | `Failed` (with the error) | `Cancelled`

`Not confirmed` is shown when the hand-over of a queued follow-up could not be confirmed (connection lost after the agent may already have started it); the child is kept so nothing that started is thrown away. **Open** switches to the child session. A settled request is not rewritten by later turns in the child.

The composer draft is cleared only after the agent acknowledged the dispatch; on any refusal the text and attachments stay.

The agent forks an independent session only from a source with Multitask armed. If Multitask was off, the client turns it on for the session and says so in the request's row; the Multitask chip appears in the composer and can be switched off there.

## Nothing left behind

- A child session that never took the work — a rejected or restored queue transfer, or a first prompt that was not admitted — is closed and deleted again; a rejected queued follow-up stays queued in the parent.
- Deleting a session that has running background requests asks first: **Cancel them and delete**, **Keep them running and delete** (they continue as ordinary sessions), or **Don't delete**. Without a decision nothing is deleted.

## Capability negotiation

The client reads `initialize._meta.omp` of the connected agent and treats only an explicit `true` as support:

- `independentFork` — required for any background request. Without it the request is refused before anything is created, and the hint omits the background chord.
- `preparedQueueTransfer` — required for **Start Multitasking**. Without it the follow-up stays queued for the session and a message says so; typed background requests still work.

The agent name, version and the standard `session/fork` capability are not used as a signal.

## Code

- `electron/prompt-routing.mjs` — the routing table (`routePrompt`), the key table (`promptRequestForKey`), the hint and capability checks. Imported by both the renderer (`src/multitask-interaction.ts`, `src/components/Composer.tsx`) and the main process (`electron/main.mjs`).
- `electron/multitask-interaction.mjs` — `startBackgroundRequest` (order of refusal, feedback, fork, hand-over and cleanup), `settleBackgroundRequestItem`, `planParentDeletion`, queue transfer.
