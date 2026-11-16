# Distributed Remote Subagents (`remote.*` & `omp worker --stdio`)

`omp` can attach SSH hosts as remote worker nodes for isolated subagent spawns (`task`, `eval` `agent()`, and `eval` `workpool()`). For interactive remote development on a checkout that already lives on a remote host, see [Remote Development (`omp remote`)](./remote-development.md).

## Architecture

```
Coordinator (local machine)                                 Remote SSH host
┌────────────────────────────────────────────────────────┐  ┌────────────────────────────────────────────────────────┐
│ 1. runIsolatedSubprocess / runSubprocessPlaced         │  │ ~/.omp/remote-work/                                    │
│    └─ RemoteHostPool (probes, slots, delay schedule)   │  │  ├─ mirrors/<repoKey>.git   (bare git mirror)          │
│ 2. syncRepoToRemote                                    │  │  ├─ deps/<repoKey>/<lockHash> (cached deps marker)     │
│    └─ git push over ControlMaster → refs/omp/run/<id>  │  │  ├─ patches/<runId>.patch   (>768 KiB out-of-band)     │
│    └─ captureRemoteBaseline (staged+unstaged+untracked)│  │  └─ runs/<runId>/worktree   (git clone --shared)       │
│ 3. ensureGatewayTunnel (-R 127.0.0.1:<rport>:...:4000) │  │                                                        │
│ 4. ssh <host> setsid omp worker --stdio (JSONL)        │  │ omp worker --stdio                                     │
│    ├─ env preamble on stdin (never in argv)            │  │  ├─ emits ready { pid, pgid, version }                 │
│    ├─ streams lifecycle / progress / event frames      │  │  ├─ materializes worktree @ refs/omp/run/<id>          │
│    ├─ heartbeat check (3 missed intervals → lost)      │  │  ├─ applies baseline patch + runs setup[] if cold      │
│    └─ receives result + delta patch (sha256 verified)  │  │  └─ captures delta patch → inline (≤768 KiB) or path   │
│ 5. mergeIsolatedChanges (patch applied to coordinator) │  └────────────────────────────────────────────────────────┘
└────────────────────────────────────────────────────────┘
```

## Configuration (`remote.*`)

All `remote.*` settings are hot-reloaded without restarting `omp`. Adding a host to `remote.hosts` probes it on the next placement; removing or disabling a host marks it `draining` so in-flight runs finish while new placements skip it.

```yaml
remote:
  enabled: true
  localThreshold: 4          # Keep runs local while fewer than 4 subagents run locally (in local-first mode)
  placement: local-first     # "local-first" | "spread"
  waitForWarmMs: 30000       # Delay-scheduling wait for a busy warm host before falling back to a cold host
  heartbeatMs: 10000         # Worker heartbeat period; 3 missed intervals mark the worker lost
  maxPatchBytes: 16777216    # 16 MiB cap on returned delta patches
  hosts:
    - name: build0
      ssh: dev@build-1.example.com:22
      slots: 6               # Optional; defaults to max(1, min(floor(nproc/2), floor(memGB/3)))
      labels: [linux, x64]
      enabled: true
      # command: "bun /path/to/packages/coding-agent/src/cli.ts" # Optional dev/test override
  repos:
    "*":
      setup:
        - "bun install --frozen-lockfile"
```

 Hosts defined in `~/.omp/agent/ssh.json` or `.omp/ssh.json` with `"worker": true` (and optional `slots`, `labels`, `command`) are also discovered when `remote.hosts` is empty.

## Checking a host (`omp remote doctor`)

`omp remote doctor` (all `remote.hosts`) or `omp remote doctor <host>` checks, without changing the host: passwordless SSH (`BatchMode`), platform and worker slots, the remote `omp` version and `omp worker --stdio` support (including an already synced build under `~/.omp/remote-work/bin/<version>/`), `git`/`git-receive-pack`, a writable work root, and whether the bare mirror for the current repository already holds its `HEAD`. Every failing check prints the exact next step; the exit code is non-zero when any check fails. `--json` prints machine-readable reports.

## Calling from `task` and `eval`

Remote placement requires `isolated: true`, `remote.enabled: true`, and `task.isolation.merge: "patch"`, and is rejected in plan mode.

### `task` tool

```json
{
  "context": "Implement and verify isolated modules in parallel.",
  "tasks": [
    {
      "name": "RemoteBuilder",
      "agent": "task",
      "isolated": true,
      "host": "auto",
      "solutionSpace": "one module implementation with unit tests",
      "task": "..."
    }
  ]
}
```

### `eval` (`agent()` and `workpool()`)

```js
const h = await agent("Run isolated refactor and tests", {
  agent: "task",
  isolated: true,
  host: "auto", // or an explicit host name from remote.hosts
});
const out = await h.wait();
```

```python
h = agent(
    "Run isolated refactor and tests",
    agent="task",
    isolated=True,
    host="auto",
)
out = await h
```

## Scheduling & Placement (`remote/host-pool.ts`)

1. **Multiplexed host probes:** Before placing work on a host, `RemoteHostPool` probes `omp --version` (requiring exact version parity with the coordinator) and `omp worker --stdio` support, logical CPU count (`nproc`), memory (`MemTotal` / `hw.memsize`), and whether `~/.omp/remote-work/mirrors/<repoKey>.git` and `~/.omp/remote-work/deps/<repoKey>` are warm.
2. **Slot calculation:** Unless `slots` is explicitly configured on the host entry, `slots = max(1, min(floor(nproc / 2), floor(memGB / 3)))`.
3. **Power-of-two choices ranking:** Eligible hosts are ranked by `(repoWarm desc, depsWarm desc, (inFlight + reserved) / slots asc)`. When the top two candidates tie on warmth and load ratio, `RemoteHostPool` breaks the tie uniformly at random between those top two candidates (Mitzenmacher 2001, DOI `10.1109/71.963420`).
4. **Delay scheduling (`remote.waitForWarmMs`):** When `host: "auto"` finds at least one warm host whose slots are all busy while cold hosts have free slots, the scheduler waits up to `W = min(remote.waitForWarmMs, coldSetupMs / 2)` for a warm slot to free before falling back to the best cold host (Zaharia et al. EuroSys 2010, DOI `10.1145/1755913.1755940`).
5. **Cost gate (`expectedRun >= 2 * (ship + setup)`):** Using per-host median timings, `host: "auto"` dispatches to a host only when the expected run duration is at least `2 × (shipMs + setupMs)`. Unmeasured hosts are allowed through once to seed their timing history.
6. **Late binding (`reserve` / `claim` / `cancel`):** Reservations hold a slot while repository sync is in flight and convert to an active `inFlight` lease on `claim()`, or release immediately on `cancel()`.

## Repository Sync & Dependency Cache (`remote/repo-sync.ts`)

- **Git object transport:** The coordinator initializes a bare mirror at `~/.omp/remote-work/mirrors/<repoKey>.git` on the remote host and pushes `HEAD:refs/omp/run/<runId>` over the multiplexed SSH ControlMaster connection. Work trees and `node_modules` are never transferred with `rsync`.
- **Uncommitted baseline:** Local staged, unstaged, and untracked changes are captured into a single binary git patch via `captureIsolationBaseline` (from `task/worktree.ts`). Patches `≤ 768 KiB` ride inline in the `RemoteRunSpec`; larger patches are uploaded to `~/.omp/remote-work/patches/<runId>.patch` and applied via `git apply --index`.
- **Lockfile-hashed dependency setup:** `computeLockfileHash` hashes whichever of `bun.lock`, `bun.lockb`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `uv.lock`, or `poetry.lock` exist in the repository root. `remote.repos[repoKey].setup` runs only when `~/.omp/remote-work/deps/<repoKey>/<lockfileHash>` is absent.

## Worker Protocol (`omp worker --stdio`)

- Invoked under `setsid` so the remote worker owns its process group (`pgid`).
- Environment variables (such as `OMP_REMOTE_GATEWAY` and `OMP_REMOTE_GATEWAY_TOKEN`) are delivered on the first line of `stdin` and unset before `exec`, never placed in the SSH command line (`argv`).
- Emits newline-delimited JSON frames on `stdout`:
  - `{"type": "ready", "pid": <number>, "pgid": <number>, "version": "<semver>"}`
  - `{"type": "pong", "ts": <number>}` in response to `{"type": "ping"}`
  - `{"type": "lifecycle" | "progress" | "event" | "tool_result", "payload": ...}`
  - `{"type": "result", "exitCode": <number>, "output": "...", "patch": { "inline" | "path", "sha256", "bytes" }, ...}`
- **Heartbeat & fault recovery:** The coordinator pings every `remote.heartbeatMs` (default 10s). Three missed intervals without any stdout frame mark the worker `lost`. If the run is isolated and idempotent (`apply=false`), the coordinator automatically re-places it once on another eligible host.
- **Abort cleanup:** On caller abort, the coordinator sends `{"type": "abort"}\n` on `stdin` and, over the ControlMaster socket, runs `kill -TERM -- -<pgid>` followed after 1.5s by `kill -KILL -- -<pgid>`.
- **Patch verification:** Before handing the result to `mergeIsolatedChanges`, the coordinator enforces `bytes <= remote.maxPatchBytes`, verifies the SHA-256 digest of the returned patch, and rejects any `diff --git` or `+++`/`---` header containing `..` path segments or absolute paths.

## Observability

A remote subagent registers in `AgentRegistry` with `home: "remote:<host>"`, which surfaces in:
- `read agent://<id>` (`Home: remote:<host>` note and progress header)
- `read proc://` and `read proc://<id>` (`[task remote:<host>]`)
- `wait` tool snapshots and the Agent Hub overlay.
