# Remote Development (`omp remote`)

`omp remote <host> [path]` runs an interactive or one-shot `omp` session directly on a remote SSH host while keeping all provider credentials (OAuth refresh tokens, OAuth access tokens, and API keys) on your local machine.

```
┌───────────────────────────────────────────┐            SSH ControlMaster             ┌───────────────────────────────────────────┐
│ Local coordinator host                    │   -R 127.0.0.1:<rport>:127.0.0.1:4000    │ Remote SSH host                           │
│                                           │ ═══════════════════════════════════════▶ │                                           │
│  ┌─────────────────────┐  ┌────────────┐  │                                          │  ┌─────────────────────────────────────┐  │
│  │ omp auth-broker     │──│ agent.db   │  │                                          │  │ omp [--cwd <path>] [-p <prompt>]    │  │
│  │ 127.0.0.1:8765      │  │ (vault)    │  │                                          │  │  - TUI, bash, read/edit, grep/glob  │  │
│  └──────────┬──────────┘  └────────────┘  │                                          │  │  - git, LSP, worktrees              │  │
│             ▼                             │                                          │  │  - OMP_REMOTE_GATEWAY               │  │
│  ┌─────────────────────┐                  │   POST /v1/pi/stream (Bearer <token>)    │  │  - OMP_REMOTE_GATEWAY_TOKEN         │  │
│  │ omp auth-gateway    │◀─────────────────┼──────────────────────────────────────────┼──┘                                     │  │
│  │ 127.0.0.1:4000      │                  │                                          │  (0 credentials in remote agent.db)     │
│  │ --clients=clients.json                 │                                          └───────────────────────────────────────────┘
│  └─────────────────────┘                  │
└───────────────────────────────────────────┘
```

## Setup

### 1. Configure the SSH host

Register the host via `omp ssh add` (stored in `~/.omp/agent/ssh.json` or `.omp/ssh.json`), `remote.hosts` in `config.yml`, or `~/.ssh/config`:

```bash
omp ssh add worker-1 --host 203.0.113.5 --user dev
```

Or in `~/.omp/agent/config.yml`:

```yaml
remote:
  hosts:
    - name: worker-1
      ssh: worker-1
```

### 2. Install or sync `omp` on the remote host

`omp remote` checks that the remote host's `omp --version` matches the local coordinator's version before starting a session:

- **Same OS and architecture** (for example `linux-arm64` → `linux-arm64`): pass `--sync-binary` to upload the local `omp` binary and its matching `pi_natives.<platform>-<arch>.node` addon to `~/.omp/remote-work/bin/<version>/` on the remote host:
  ```bash
  omp remote worker-1 ~/work/repo --sync-binary
  ```
- **Different OS or architecture** (for example `linux-arm64` → `linux-x64` or `darwin-arm64`): `omp remote` prints the exact install command for the remote platform:
  ```bash
  mise use -g npm:@oh-my-pi/pi-coding-agent@<version> || \
    bun install -g @oh-my-pi/pi-coding-agent@<version> @oh-my-pi/pi-natives@<version> @oh-my-pi/pi-natives-<platform>-<arch>@<version>
  ```

### 3. Run interactive or non-interactive sessions

```bash
# Interactive TUI on the remote host in ~/work/repo
omp remote worker-1 ~/work/repo

# Explicit --cwd flag
omp remote worker-1 --cwd ~/work/repo

# Non-interactive one-shot prompt (-p / --print)
omp remote worker-1 ~/work/repo -p "run the test suite and summarize any failures"

# Restrict the remote session's gateway token to specific models
omp remote worker-1 ~/work/repo --model anthropic/claude-sonnet-4-5 --model openai-codex/*
```

## What runs where

| Component | Runs on | Details |
| --- | --- | --- |
| Credential vault (`agent.db`), OAuth refresh (`auth-broker`), account-pool selection (`auth-gateway`) | **Local host** | Bound to `127.0.0.1` only; started automatically as child processes when not already running and reused across sessions. |
| Model requests (`/v1/pi/stream`) | **Local host** (via SSH reverse tunnel) | The remote `omp` sets `transport: "pi-native"` across all providers when `OMP_REMOTE_GATEWAY` and `OMP_REMOTE_GATEWAY_TOKEN` are present in its environment. |
| TUI, `bash`, `read`, `edit`, `write`, `grep`, `glob`, `ast_grep`, `ast_edit`, `git`, LSP, task worktrees | **Remote host** | Executes natively against the remote filesystem and toolchains with zero per-file network round trips. |
| Local files from the remote session | **Local host** (on demand) | Reachable via `ssh://<local-host>/...` when the local machine runs `sshd`. |

## Security model

1. **Zero credentials on the remote host:** Neither `agent.db` credentials, OAuth refresh tokens, OAuth access tokens, nor provider API keys are copied to the remote machine. The remote `omp` authenticates only to the tunnelled `omp auth-gateway`.
2. **Loopback-only listeners and SSH reverse forwarding:** Both `omp auth-broker serve` (`127.0.0.1:8765`) and `omp auth-gateway serve` (`127.0.0.1:4000`) bind exclusively to loopback on the local host. `ensureGatewayTunnel` opens `ssh -O forward -R 127.0.0.1:<remotePort>:127.0.0.1:<gatewayPort>` over the host's multiplexed ControlMaster socket.
3. **Scoped, hashed per-host client tokens:** Each tunnel mints a fresh 256-bit random bearer token for the host and writes only its hex SHA-256 digest (`tokenSha256`) plus optional `models` and `accounts` allow-lists into `~/.omp/remote/gateway/clients.json` via an atomic temporary-file write and rename (`0600`).
4. **Immediate revocation on exit:** When `omp remote` exits (or `tunnel.close()` is called), the coordinator removes the host's entry from `clients.json` and runs `ssh -O cancel -R …` on the ControlMaster socket. The gateway reloads `clients.json` and rejects the revoked token.
5. **Environment-only token handoff:** `ensureGatewayTunnel` returns `{ OMP_REMOTE_GATEWAY, OMP_REMOTE_GATEWAY_TOKEN }` in `handle.env` and never places the token in the reverse-forward argv or in persistent files on the remote host.
